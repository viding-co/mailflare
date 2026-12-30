package main

import (
	"bytes"
	"cmp"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
)

const (
	testKey     = "abcdEFGH12345678"
	testAddress = "team@viding.test"
)

type fakeMail struct {
	id, folder, raw string
	flags           map[string]bool
	extra           map[string]any
	at              time.Time
}

// fakeMailflare answers JMAP the way src/lib/jmap does, and keeps UIDs the way src/uids.ts does.
type fakeMailflare struct {
	sync.Mutex
	key       string
	mails     map[string]*fakeMail
	log       []string // changed ids; the state is its length
	forgotten bool
	blobs     map[string]string
	sent      []string // raw mail as submitted
	refuse    string   // why submissions are refused
	broken    bool     // submissions are delivered but answered with an error
}

func (f *fakeMailflare) changed(id string) { f.log = append(f.log, id) }

func (f *fakeMailflare) put(m *fakeMail) {
	f.Lock()
	defer f.Unlock()
	if m.at.IsZero() {
		m.at = time.Date(2026, 12, 1, 8, 0, len(f.log), 0, time.UTC)
	}
	f.mails[m.id] = m
	f.log = append(f.log, m.id)
}

func (f *fakeMailflare) remove(id string) {
	f.Lock()
	defer f.Unlock()
	delete(f.mails, id)
	f.log = append(f.log, id)
}

func (f *fakeMailflare) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.Lock()
	defer f.Unlock()
	reply := func(v any) { json.NewEncoder(w).Encode(v) }
	if r.Header.Get("Authorization") != "Bearer "+f.key {
		w.WriteHeader(401)
		return
	}
	state := fmt.Sprint(len(f.log))
	if r.URL.Path == "/jmap/session" {
		reply(map[string]any{"state": state, "primaryAccounts": map[string]string{"urn:ietf:params:jmap:mail": "usr"}})
		return
	}
	if r.URL.Path == "/jmap/upload/usr" {
		data, _ := io.ReadAll(r.Body)
		id := fmt.Sprintf("up~%d", len(f.blobs))
		f.blobs[id] = string(data)
		w.WriteHeader(201)
		reply(map[string]any{"blobId": id})
		return
	}
	if path, ok := strings.CutPrefix(r.URL.Path, "/jmap/download/usr/"); ok {
		id := strings.TrimSuffix(path, "/blob")
		if m := f.mails[strings.TrimPrefix(id, "msg~")]; m != nil {
			io.WriteString(w, m.raw)
		} else if blob, ok := f.blobs[id]; ok {
			io.WriteString(w, blob)
		} else {
			w.WriteHeader(404)
		}
		return
	}
	var request struct{ MethodCalls [][]json.RawMessage }
	json.NewDecoder(r.Body).Decode(&request)
	var method string
	var args struct {
		IDs        []string
		Position   int
		Limit      int
		SinceState string
		Update     map[string]map[string]any
		Destroy    []string
		Emails     map[string]struct {
			BlobID     string
			MailboxIDs map[string]bool
			Keywords   map[string]bool
		}
		Create map[string]struct{ EmailID, IdentityID string }
	}
	json.Unmarshal(request.MethodCalls[0][0], &method)
	json.Unmarshal(request.MethodCalls[0][1], &args)
	answer := map[string]any{}
	switch method {
	case "Mailbox/get":
		list := []map[string]any{{"id": "mb", "name": "Team <" + testAddress + ">"}, {"id": "other", "name": "other@viding.test"}}
		for id, name := range map[string]string{"mb~inbox": "Inbox", "mb~sent": "Sent", "mb~drafts": "Drafts", "mb~trash": "Trash"} {
			list = append(list, map[string]any{"id": id, "name": name, "parentId": "mb", "role": strings.TrimPrefix(id, "mb~")})
		}
		list = append(list, map[string]any{"id": "mb~f~1", "name": "Klien / 2026", "parentId": "mb"}, map[string]any{"id": "other~inbox", "name": "Inbox", "parentId": "other", "role": "inbox"})
		answer["list"] = list
	case "Email/query":
		var all []*fakeMail
		for _, m := range f.mails {
			if strings.HasPrefix(m.folder, "mb~") {
				all = append(all, m)
			}
		}
		slices.SortFunc(all, func(a, b *fakeMail) int { return cmp.Or(a.at.Compare(b.at), strings.Compare(a.id, b.id)) })
		ids := []string{}
		for _, m := range all[min(args.Position, len(all)):min(args.Position+args.Limit, len(all))] {
			ids = append(ids, m.id)
		}
		answer["ids"], answer["queryState"] = ids, state
	case "Email/changes":
		var since int
		fmt.Sscan(args.SinceState, &since)
		if f.forgotten {
			reply(map[string]any{"methodResponses": []any{[]any{"error", map[string]string{"type": "cannotCalculateChanges"}, "0"}}})
			return
		}
		updated, destroyed := []string{}, []string{}
		for _, id := range f.log[since:] {
			if f.mails[id] != nil {
				updated = append(updated, id)
			} else {
				destroyed = append(destroyed, id)
			}
		}
		answer["newState"], answer["updated"], answer["destroyed"], answer["created"] = state, updated, destroyed, []string{}
	case "Email/get":
		list := []map[string]any{}
		for _, id := range args.IDs {
			if m := f.mails[id]; m != nil {
				item := map[string]any{"id": id, "mailboxIds": map[string]bool{m.folder: true}, "keywords": m.flags, "receivedAt": m.at}
				for key, value := range m.extra {
					item[key] = value
				}
				list = append(list, item)
			}
		}
		answer["list"] = list
	case "Identity/get":
		answer["list"] = []map[string]any{{"id": "other~other@viding.test", "email": "other@viding.test"}, {"id": "mb~" + testAddress, "email": testAddress}}
	case "Email/set":
		refused := map[string]any{}
		for id, patch := range args.Update {
			m := f.mails[id]
			if m == nil {
				refused[id] = map[string]string{"type": "notFound"}
				continue
			}
			for key, value := range patch {
				if keyword, ok := strings.CutPrefix(key, "keywords/"); ok {
					m.flags[keyword] = value == true
				} else if key == "mailboxIds" {
					for folder := range value.(map[string]any) {
						if folder == "mb~sent" {
							refused[id] = map[string]string{"type": "invalidProperties", "description": "Received mail cannot be moved to Sent"}
						} else {
							m.folder = folder
						}
					}
				}
			}
			f.changed(id)
		}
		for _, id := range args.Destroy {
			if m := f.mails[id]; m != nil && m.folder != "mb~trash" && m.folder != "mb~drafts" {
				m.folder = "mb~trash"
			} else {
				delete(f.mails, id)
			}
			f.changed(id)
		}
		answer["notUpdated"] = refused
	case "Email/import":
		for name, email := range args.Emails {
			if !email.MailboxIDs["mb~drafts"] {
				answer["notCreated"] = map[string]any{name: map[string]string{"type": "invalidProperties", "description": "New messages can only be created in a Drafts mailbox"}}
				continue
			}
			id := fmt.Sprintf("draft%d", len(f.log))
			f.mails[id] = &fakeMail{id: id, folder: "mb~drafts", raw: f.blobs[email.BlobID], flags: email.Keywords, at: time.Date(2026, 12, 2, 8, 0, len(f.log), 0, time.UTC)}
			f.changed(id)
			answer["created"] = map[string]any{name: map[string]string{"id": id}}
		}
	case "EmailSubmission/set":
		for name, submission := range args.Create {
			draft := f.mails[submission.EmailID]
			if f.refuse != "" {
				answer["notCreated"] = map[string]any{name: map[string]string{"type": "forbidden", "description": f.refuse}}
				break
			}
			if submission.IdentityID != "mb~"+testAddress || draft == nil {
				answer["notCreated"] = map[string]any{name: map[string]string{"type": "invalidProperties"}}
				break
			}
			f.sent = append(f.sent, draft.raw)
			delete(f.mails, draft.id)
			f.changed(draft.id)
			id := fmt.Sprintf("sent%d", len(f.sent))
			f.mails[id] = &fakeMail{id: id, folder: "mb~sent", raw: draft.raw, flags: map[string]bool{"$seen": true}, at: draft.at}
			f.changed(id)
			if f.broken {
				w.WriteHeader(500)
				return
			}
			answer["created"] = map[string]any{name: map[string]string{"id": id}}
			reply(map[string]any{"methodResponses": []any{[]any{method, answer, "0"}, []any{"Email/set", map[string]any{"destroyed": []string{draft.id}}, "0"}}})
			return
		}
	}
	reply(map[string]any{"methodResponses": []any{[]any{method, answer, "0"}}})
}

type harness struct {
	*testing.T
	fake   *fakeMailflare
	url    string
	cert   tls.Certificate
	uidDir string
	addr   map[string]string // by protocol
}

func start(t *testing.T) *harness {
	previous := checkEvery
	checkEvery = 20 * time.Millisecond
	t.Cleanup(func() { checkEvery = previous })
	fake := &fakeMailflare{key: testKey, mails: map[string]*fakeMail{}, blobs: map[string]string{}}
	server := httptest.NewServer(fake)
	t.Cleanup(server.Close)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	template := &x509.Certificate{SerialNumber: big.NewInt(1), NotAfter: time.Now().Add(time.Hour), DNSNames: []string{"imap.test", "smtp.test"}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{T: t, fake: fake, url: server.URL, cert: tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, uidDir: t.TempDir()}
	h.restart()
	return h
}

// restart is a new container: empty memory and cache, the same Mailflare and UID files.
func (h *harness) restart() {
	h.addr = map[string]string{}
	listeners := map[string]net.Listener{}
	for _, protocol := range []string{"imaps", "smtps", "submission"} {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			h.Fatal(err)
		}
		h.Cleanup(func() { listener.Close() })
		listeners[protocol], h.addr[protocol] = listener, listener.Addr().String()
	}
	g := newGateway(h.url, h.uidDir, h.TempDir())
	go g.serve(listeners["imaps"], listeners["smtps"], listeners["submission"], &tls.Config{Certificates: []tls.Certificate{h.cert}}, "mail.test")
}

func (h *harness) dial(protocol, ip string) net.Conn {
	dialer := net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(ip)}}
	raw, err := dialer.Dial("tcp", h.addr[protocol])
	if err != nil {
		h.Fatal(err)
	}
	if protocol == "submission" {
		return raw
	}
	return tls.Client(raw, &tls.Config{InsecureSkipVerify: true})
}

func (h *harness) imap(options *imapclient.Options) *imapclient.Client {
	c := imapclient.New(h.dial("imaps", "127.0.0.1"), options)
	h.Cleanup(func() { c.Close() })
	return c
}

func (h *harness) login(options *imapclient.Options) *imapclient.Client {
	c := h.imap(options)
	if err := c.Login(testAddress, "abcd EFGH 1234 5678").Wait(); err != nil {
		h.Fatal(err)
	}
	return c
}

func (h *harness) uids(c *imapclient.Client, folder string) map[string]imap.UID {
	data, err := c.Select(folder, nil).Wait()
	if err != nil {
		h.Fatal(err)
	}
	found := map[string]imap.UID{}
	if data.NumMessages == 0 {
		return found
	}
	messages, err := c.Fetch(imap.SeqSet{{Start: 1, Stop: 0}}, &imap.FetchOptions{UID: true, Envelope: true}).Collect()
	if err != nil {
		h.Fatal(err)
	}
	for _, m := range messages {
		found[m.Envelope.Subject] = m.UID
	}
	return found
}

func received(id, folder, subject string) *fakeMail {
	return &fakeMail{id: id, folder: folder, flags: map[string]bool{}, raw: "Received: by test\r\nFrom: a@x.test\r\nTo: " + testAddress + "\r\nSubject: " + subject + "\r\nContent-Type: text/plain\r\n\r\nBody of " + subject + "\r\n"}
}

func TestReadsFoldersFlagsAndSearch(t *testing.T) {
	h := start(t)
	for i := range 450 { // more than two pages
		h.fake.put(received(fmt.Sprintf("m%03d", i), "mb~inbox", fmt.Sprintf("mail %03d", i)))
	}
	seen := received("s", "mb~f~1", "filed")
	seen.flags["$seen"], seen.flags["$flagged"] = true, true
	seen.raw = strings.ReplaceAll(seen.raw, "\r\n", "\n")
	h.fake.put(seen)
	h.fake.put(received("x", "other~inbox", "someone else's"))

	c := h.login(nil)
	folders, err := c.List("", "*", nil).Collect()
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, f := range folders {
		names = append(names, f.Mailbox)
	}
	slices.Sort(names)
	if got := strings.Join(names, ","); got != "Drafts,INBOX,Klien _ 2026,Sent,Trash" {
		t.Fatalf("folders: %s", got)
	}
	if uids := h.uids(c, "INBOX"); len(uids) != 450 || uids["mail 000"] != 1 || uids["mail 449"] != 450 {
		t.Fatalf("inbox: %d messages, first %d", len(uids), uids["mail 000"])
	}
	found, err := c.UIDSearch(&imap.SearchCriteria{Body: []string{"BODY OF MAIL 123"}}, nil).Wait()
	if err != nil || fmt.Sprint(found.AllUIDs()) != "[124]" {
		t.Fatalf("search: %v %v", found, err)
	}
	c.Select("Klien _ 2026", nil).Wait()
	messages, err := c.Fetch(imap.SeqSetNum(1), &imap.FetchOptions{Flags: true, RFC822Size: true, BodySection: []*imap.FetchItemBodySection{{}}}).Collect()
	if err != nil || len(messages) != 1 {
		t.Fatal(messages, err)
	}
	body := messages[0].FindBodySection(&imap.FetchItemBodySection{})
	if bytes.Count(body, []byte("\n")) != bytes.Count(body, []byte("\r\n")) || int64(len(body)) != messages[0].RFC822Size {
		t.Fatalf("size %d for %q", messages[0].RFC822Size, body)
	}
	if len(messages[0].Flags) != 2 {
		t.Fatalf("flags: %v", messages[0].Flags)
	}
}

func TestSentMailKeepsItsAttachment(t *testing.T) {
	h := start(t)
	h.fake.blobs["att~1"], h.fake.blobs["att~2"] = "%PDF-1.7 invoice", "PNG"
	h.fake.put(&fakeMail{id: "out", folder: "mb~sent", flags: map[string]bool{"$seen": true},
		raw: "From: " + testAddress + "\r\nTo: b@x.test\r\nSubject: Penawaran é\r\nDate: Tue, 01 Dec 2026 08:00:00 GMT\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Halo</p>",
		extra: map[string]any{
			"subject": "Penawaran é", "messageId": []string{"id@x"},
			"from":        []any{map[string]any{"name": "Tim Viding", "email": testAddress}},
			"to":          []any{map[string]any{"email": "b@x.test"}},
			"bodyValues":  map[string]any{"1": map[string]string{"value": "Halo é"}, "2": map[string]string{"value": "<p>Halo é</p><img src=cid:logo>"}},
			"attachments": []any{map[string]any{"blobId": "att~2", "name": "logo.png", "type": "image/png", "disposition": "inline", "cid": "logo"}, map[string]any{"blobId": "att~1", "name": "Invoice é.pdf", "type": "application/pdf", "disposition": "attachment"}},
		}})
	fetch := func() []byte {
		c := h.login(nil)
		c.Select("Sent", nil).Wait()
		messages, err := c.Fetch(imap.SeqSetNum(1), &imap.FetchOptions{BodySection: []*imap.FetchItemBodySection{{Peek: true}}}).Collect()
		if err != nil || len(messages) != 1 {
			t.Fatal(messages, err)
		}
		return messages[0].FindBodySection(&imap.FetchItemBodySection{Peek: true})
	}
	raw := fetch()
	reader, err := mail.CreateReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	if subject, _ := reader.Header.Subject(); subject != "Penawaran é" {
		t.Fatalf("subject %q", subject)
	}
	contents := []string{}
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		} else if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(part.Body)
		if header, ok := part.Header.(*mail.AttachmentHeader); ok {
			name, _ := header.Filename()
			data = append([]byte(name+"="), data...)
		}
		contents = append(contents, string(data))
	}
	if got := strings.Join(contents, "|"); got != "Halo é|<p>Halo é</p><img src=cid:logo>|PNG|Invoice é.pdf=%PDF-1.7 invoice" {
		t.Fatalf("parts: %s\n%s", got, raw)
	}
	h.restart()
	if !bytes.Equal(raw, fetch()) {
		t.Fatal("the same message has different bytes after a restart")
	}
}

func TestUIDsSurviveRestartAndEditedDraftsGetNewOnes(t *testing.T) {
	h := start(t)
	draft := func(body string) *fakeMail {
		return &fakeMail{id: "d", folder: "mb~drafts", at: time.Unix(1, 0), flags: map[string]bool{"$draft": true},
			raw:   "From: " + testAddress + "\r\nTo: \r\nSubject: draft\r\nDate: x\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" + body,
			extra: map[string]any{"subject": "draft", "bodyValues": map[string]any{"1": map[string]string{"value": body}}}}
	}
	h.fake.put(received("a", "mb~inbox", "one"))
	h.fake.put(received("b", "mb~inbox", "two"))
	h.fake.put(received("c", "mb~inbox", "three"))
	h.fake.put(draft("v1"))
	c := h.login(nil)
	h.uids(c, "INBOX")
	if got := h.uids(c, "Drafts"); got["draft"] != 1 {
		t.Fatal(got)
	}
	h.fake.remove("c")
	h.fake.put(received("e", "mb~inbox", "four"))
	h.fake.put(draft("v2"))
	time.Sleep(2 * checkEvery)
	want := map[string]imap.UID{"one": 1, "two": 2, "four": 4}
	for _, when := range []string{"before restart", "after restart", "after lost history"} {
		if got := h.uids(c, "INBOX"); fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("%s: %v", when, got)
		}
		if got := h.uids(c, "Drafts"); got["draft"] != 2 {
			t.Fatalf("%s: edited draft has UID %d", when, got["draft"])
		}
		if when == "before restart" {
			h.restart()
			c = h.login(nil)
		} else {
			h.fake.forgotten = true
			seen := received("a", "mb~inbox", "one")
			seen.at, seen.flags["$seen"] = time.Unix(2, 0), true
			h.fake.put(seen)
			time.Sleep(2 * checkEvery)
		}
	}
}

func TestIdleReportsNewsAndRevokedPasswordDisconnects(t *testing.T) {
	h := start(t)
	h.fake.put(received("a", "mb~inbox", "one"))
	exists, expunged := make(chan uint32, 9), make(chan uint32, 9)
	c := h.login(&imapclient.Options{UnilateralDataHandler: &imapclient.UnilateralDataHandler{
		Mailbox: func(data *imapclient.UnilateralDataMailbox) {
			if data.NumMessages != nil {
				exists <- *data.NumMessages
			}
		},
		Expunge: func(seq uint32) { expunged <- seq },
	}})
	c.Select("INBOX", nil).Wait()
	idle, err := c.Idle()
	if err != nil {
		t.Fatal(err)
	}
	wait := func(what string, from chan uint32, want uint32) {
		t.Helper()
		for {
			select {
			case got := <-from:
				if got == want {
					return
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("no news about %s", what)
			}
		}
	}
	h.fake.put(received("b", "mb~inbox", "two"))
	wait("new mail", exists, 2)
	h.fake.remove("a")
	wait("removed mail", expunged, 1)
	h.fake.Lock()
	h.fake.key = "revoked"
	h.fake.Unlock()
	select {
	case <-c.Closed():
	case <-time.After(5 * time.Second):
		t.Fatal("still connected with a revoked app password")
	}
	idle.Close()
	if err := h.imap(nil).Login(testAddress, testKey).Wait(); err == nil {
		t.Fatal("logged in with a revoked app password")
	}
}

func TestRefusesWrongLoginsAndReadOnlyWrites(t *testing.T) {
	h := start(t)
	h.fake.put(received("a", "mb~inbox", "one"))
	c := h.login(nil)
	if _, err := c.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
		t.Fatal(err)
	}
	if c.Store(imap.SeqSetNum(1), &imap.StoreFlags{Op: imap.StoreFlagsAdd, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close() == nil {
		t.Error("changed flags after EXAMINE")
	}
	for _, login := range [][2]string{{testAddress, "0000000000000000"}, {testAddress, "account password"}, {"nobody@viding.test", testKey}} {
		if err := h.imap(nil).Login(login[0], login[1]).Wait(); err == nil {
			t.Errorf("logged in as %v", login)
		}
	}
	for range failuresPerAccount {
		h.imap(nil).Login(testAddress, "0000000000000000").Wait()
	}
	if err := h.imap(nil).Login(testAddress, testKey).Wait(); err == nil {
		t.Fatal("no limit on failed logins")
	}
	other := imapclient.New(h.dial("imaps", "127.0.0.2"), nil)
	defer other.Close()
	if err := other.Login(testAddress, testKey).Wait(); err != nil {
		t.Fatalf("another address is blocked too: %v", err)
	}
}

func (h *harness) mail(id string) *fakeMail {
	h.fake.Lock()
	defer h.fake.Unlock()
	if m := h.fake.mails[id]; m != nil {
		copied := *m
		copied.flags = maps.Clone(m.flags)
		return &copied
	}
	return nil
}

func TestFlagsMoveAndDelete(t *testing.T) {
	h := start(t)
	for _, id := range []string{"a", "b", "c", "d"} {
		h.fake.put(received(id, "mb~inbox", id))
	}
	c := h.login(nil)
	c.Select("INBOX", nil).Wait()
	store := func(set imap.NumSet, op imap.StoreFlagsOp, flags ...imap.Flag) {
		t.Helper()
		if err := c.Store(set, &imap.StoreFlags{Op: op, Flags: flags}, nil).Close(); err != nil {
			t.Fatal(err)
		}
	}
	store(imap.UIDSetNum(1), imap.StoreFlagsAdd, imap.FlagSeen, imap.FlagFlagged, imap.FlagAnswered)
	store(imap.UIDSetNum(1), imap.StoreFlagsDel, imap.FlagFlagged)
	if m := h.mail("a"); !m.flags["$seen"] || m.flags["$flagged"] {
		t.Fatal(m.flags)
	}
	store(imap.UIDSetNum(1), imap.StoreFlagsSet)
	if h.mail("a").flags["$seen"] {
		t.Fatal("still read")
	}

	if _, err := c.Move(imap.UIDSetNum(1), "Klien _ 2026").Wait(); err != nil || h.mail("a").folder != "mb~f~1" {
		t.Fatal(err, h.mail("a"))
	}
	// The way of apps without MOVE.
	if _, err := c.Copy(imap.UIDSetNum(2), "Klien _ 2026").Wait(); err != nil {
		t.Fatal(err)
	}
	store(imap.UIDSetNum(2), imap.StoreFlagsAdd, imap.FlagDeleted)
	if err := c.Expunge().Close(); err != nil || h.mail("b").folder != "mb~f~1" {
		t.Fatal(err, h.mail("b"))
	}
	if _, err := c.Move(imap.UIDSetNum(3), "Sent").Wait(); err == nil {
		t.Error("moved received mail to Sent")
	}
	if _, err := c.Move(imap.UIDSetNum(3), "Nowhere").Wait(); err == nil {
		t.Error("moved to a folder that does not exist")
	}

	store(imap.UIDSetNum(3), imap.StoreFlagsAdd, imap.FlagDeleted)
	if h.mail("c").folder != "mb~inbox" {
		t.Fatal("removed before EXPUNGE")
	}
	if err := c.Expunge().Close(); err != nil || h.mail("c").folder != "mb~trash" {
		t.Fatal(err, h.mail("c"))
	}
	if got := h.uids(c, "INBOX"); len(got) != 1 || got["d"] != 4 {
		t.Fatal(got)
	}
	if got := h.uids(c, "Klien _ 2026"); len(got) != 2 {
		t.Fatal(got)
	}
	// In Trash it must be marked again before it is gone for good.
	h.uids(c, "Trash")
	c.Expunge().Close()
	if h.mail("c") == nil {
		t.Fatal("arrived in Trash marked for removal")
	}
	store(imap.SeqSetNum(1), imap.StoreFlagsAdd, imap.FlagDeleted)
	if err := c.Expunge().Close(); err != nil || h.mail("c") != nil {
		t.Fatal(err, h.mail("c"))
	}
}

func TestExpungeSparesMailJustMovedToTrash(t *testing.T) {
	h := start(t)
	h.fake.put(received("a", "mb~inbox", "one"))
	c := h.login(nil)
	c.Select("INBOX", nil).Wait()
	if err := c.Store(imap.SeqSetNum(1), &imap.StoreFlags{Op: imap.StoreFlagsAdd, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
		t.Fatal(err)
	}
	h.fake.Lock()
	h.fake.mails["a"].folder = "mb~trash" // in the browser, before the gateway noticed
	h.fake.changed("a")
	h.fake.Unlock()
	if err := c.Expunge().Close(); err != nil {
		t.Fatal(err)
	}
	if m := h.mail("a"); m == nil || m.folder != "mb~trash" {
		t.Fatal("gone for good", m)
	}
}

func (h *harness) smtp(protocol string) *smtp.Client {
	h.Helper()
	c := smtp.NewClient(h.dial(protocol, "127.0.0.1"))
	if protocol == "submission" {
		if err := c.Auth(sasl.NewPlainClient("", testAddress, testKey)); err == nil {
			h.Fatal("took a password before TLS")
		}
		var err error
		if c, err = smtp.NewClientStartTLS(h.dial(protocol, "127.0.0.1"), &tls.Config{InsecureSkipVerify: true}); err != nil {
			h.Fatal(err)
		}
	}
	h.Cleanup(func() { c.Close() })
	return c
}

func letter(id, from, headers string) string {
	return "From: Team <" + from + ">\r\nTo: Ani <ani@x.test>\r\nCc: budi@x.test\r\n" + headers + "Subject: Halo\r\nMessage-ID: <" + id + ">\r\nContent-Type: text/plain\r\n\r\nHalo\r\n.titik\r\n"
}

func TestSending(t *testing.T) {
	h := start(t)
	everyone := []string{"ani@x.test", "Budi@x.test", "rahasia@x.test"}
	send := func(protocol, raw string, to ...string) error {
		t.Helper()
		c := h.smtp(protocol)
		if err := c.Auth(sasl.NewPlainClient("", testAddress, testKey)); err != nil {
			t.Fatal(err)
		}
		return c.SendMail(testAddress, to, strings.NewReader(raw))
	}
	count := func(want int) {
		t.Helper()
		h.fake.Lock()
		defer h.fake.Unlock()
		if len(h.fake.sent) != want {
			t.Fatalf("%d messages delivered, not %d", len(h.fake.sent), want)
		}
		for id, m := range h.fake.mails {
			if m.folder == "mb~drafts" {
				t.Fatalf("draft %s left behind", id)
			}
		}
	}
	if err := h.smtp("smtps").Mail(testAddress, nil); err == nil {
		t.Fatal("accepted mail without a login")
	}

	one := letter("1@phone", testAddress, "")
	if err := send("smtps", one, everyone...); err != nil {
		t.Fatal(err)
	}
	count(1)
	raw := h.fake.sent[0]
	head, body, _ := strings.Cut(raw, "\r\n\r\n")
	if !strings.Contains(head, "Bcc: <rahasia@x.test>") || strings.Contains(head, "Bcc: <ani") || body != "Halo\r\n.titik\r\n" {
		t.Fatal(raw)
	}
	// The app lost the answer and tries again.
	if err := send("smtps", one, everyone...); err != nil {
		t.Fatal(err)
	}
	count(1)
	if err := send("submission", letter("2@phone", testAddress, "Bcc: rahasia@x.test\r\n"), everyone...); err != nil {
		t.Fatal(err)
	}
	count(2)
	if strings.Count(h.fake.sent[1], "rahasia@x.test") != 1 {
		t.Fatal(h.fake.sent[1])
	}

	if send("smtps", letter("3@phone", testAddress, ""), "ani@x.test") == nil {
		t.Error("mailed someone the app did not ask for")
	}
	if send("smtps", letter("4@phone", "bos@viding.test", ""), everyone...) == nil {
		t.Error("sent as someone else")
	}
	h.fake.Lock()
	h.fake.refuse = "Recipient is suppressed"
	h.fake.Unlock()
	if err := send("smtps", letter("5@phone", testAddress, ""), everyone...); err == nil || !strings.Contains(err.Error(), "suppressed") {
		t.Error(err)
	}
	count(2)
	h.fake.Lock()
	h.fake.refuse, h.fake.broken = "", true
	h.fake.Unlock()
	var failure *smtp.SMTPError
	if err := send("smtps", letter("6@phone", testAddress, ""), everyone...); !errors.As(err, &failure) || failure.Code != 554 {
		t.Errorf("an unconfirmed message invites a retry: %v", err)
	}
	count(3)

	// What apps do after sending: store their own copy.
	c := h.login(nil)
	appendTo := func(folder, raw string) error {
		cmd := c.Append(folder, int64(len(raw)), &imap.AppendOptions{Flags: []imap.Flag{imap.FlagSeen}})
		io.WriteString(cmd, raw)
		cmd.Close()
		_, err := cmd.Wait()
		return err
	}
	if err := appendTo("Sent", one); err != nil {
		t.Error(err)
	}
	if data, _ := c.Select("Sent", nil).Wait(); data == nil || data.NumMessages != 3 {
		t.Errorf("the copy in Sent is there twice: %+v", data)
	}
	if appendTo("Sent", letter("9@phone", testAddress, "")) == nil || appendTo("INBOX", one) == nil {
		t.Error("stored a message where Mailflare cannot")
	}
	if err := appendTo("Drafts", letter("7@phone", testAddress, "")); err != nil {
		t.Error(err)
	}
	if got := h.uids(c, "Drafts"); len(got) != 1 {
		t.Error(got)
	}
}

func TestUIDsAreNeverReused(t *testing.T) {
	dir := t.TempDir()
	assign := func(folder string, keys ...string) *uidFile {
		t.Helper()
		numbers, err := assignUIDs(dir, folder, keys)
		if err != nil {
			t.Fatal(err)
		}
		return numbers
	}
	first := assign("in", "a", "b", "c")
	if assign("in", "a", "b").Next != 4 {
		t.Error("the number of the newest message came free")
	}
	later := assign("in", "a", "b", "c", "d")
	if later.UIDs["a"] != 1 || later.UIDs["c"] != 4 || later.UIDs["d"] != 5 || later.Validity != first.Validity {
		t.Error(later)
	}
	if assign("sent", "a").UIDs["a"] != 1 || len(assign("in").UIDs) != 0 || assign("in", "e").UIDs["e"] != 6 {
		t.Error("folders are not separate, or an emptied folder starts over")
	}
}

func TestCertificateIsReloaded(t *testing.T) {
	dir := t.TempDir()
	c := &certificate{certFile: dir + "/c", keyFile: dir + "/k"}
	write := func(serial int64, keyToo bool) {
		key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		template := &x509.Certificate{SerialNumber: big.NewInt(serial)}
		der, _ := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
		os.WriteFile(c.certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600)
		os.Chtimes(c.certFile, time.Time{}, time.Unix(serial, 0))
		if keyToo {
			data, _ := x509.MarshalPKCS8PrivateKey(key)
			os.WriteFile(c.keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: data}), 0o600)
		}
	}
	serial := func() int64 {
		t.Helper()
		pair, err := c.get(nil)
		if err != nil {
			t.Fatal(err)
		}
		return pair.Leaf.SerialNumber.Int64()
	}
	write(1, true)
	if serial() != 1 {
		t.Fatal("wrong certificate")
	}
	write(2, false) // half replaced
	if serial() != 1 {
		t.Fatal("no fallback")
	}
	write(3, true)
	if serial() != 3 {
		t.Fatal("not reloaded")
	}
}

func TestTraceKeepsSecretsOut(t *testing.T) {
	var out bytes.Buffer
	log.SetOutput(&out)
	defer log.SetOutput(os.Stderr)
	tr := &trace{label: "imap#1", pending: map[string]pendingCommand{}}
	tr.received([]byte("a1 LOGIN \"me@viding.test\" \"sec"))
	tr.received([]byte("Please fetch private words\r\nI select mail content\r\n"))
	tr.received([]byte("ret\"\r\na2 UID FETCH 1:* (FLAGS)\r\na3 UID SEARCH TEXT private\r\n"))
	tr.sent([]byte("* 1 FETCH (BODY[] {20}\r\nzz BAD mail content\r\n)\r\na1 OK done\r\na2 NO [X] refused\r\n"))
	tr.closed()
	got := out.String()
	for _, secret := range []string{"me@", "secret", "private", "mail content"} {
		if strings.Contains(got, secret) {
			t.Errorf("logged %q:\n%s", secret, got)
		}
	}
	for _, want := range []string{"LOGIN -> OK", "UID FETCH 1:* (FLAGS) -> NO [X] refused", "UID SEARCH"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q:\n%s", want, got)
		}
	}
	for ip, want := range map[string]string{"66.102.6.1": "66.102.*", "2404:6800:4003::1": "2404:6800:4003:*", "unknown": ":*"} {
		if network(ip) != want {
			t.Errorf("network(%s) = %s", ip, network(ip))
		}
	}
}
