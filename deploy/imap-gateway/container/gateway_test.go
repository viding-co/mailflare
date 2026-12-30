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
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/smtp"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message/mail"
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
	uids      map[string]map[string]uint32
	next      map[string]uint32
}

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
	if r.URL.Path == "/uids" {
		var requests []uidRequest
		json.NewDecoder(r.Body).Decode(&requests)
		answers := []map[string]any{}
		for _, request := range requests {
			known, kept := f.uids[request.Folder], map[string]uint32{}
			uids := []uint32{}
			for _, key := range request.Keys {
				if known[key] == 0 {
					f.next[request.Folder]++
					kept[key] = f.next[request.Folder]
				} else {
					kept[key] = known[key]
				}
				uids = append(uids, kept[key])
			}
			f.uids[request.Folder] = kept
			answers = append(answers, map[string]any{"uidValidity": 7, "uidNext": f.next[request.Folder] + 1, "uids": uids})
		}
		reply(answers)
		return
	}
	if r.Header.Get("Authorization") != "Bearer "+f.key {
		w.WriteHeader(401)
		return
	}
	state := fmt.Sprint(len(f.log))
	if r.URL.Path == "/jmap/session" {
		reply(map[string]any{"state": state, "primaryAccounts": map[string]string{"urn:ietf:params:jmap:mail": "usr"}})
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
	}
	reply(map[string]any{"methodResponses": []any{[]any{method, answer, "0"}}})
}

type harness struct {
	*testing.T
	fake *fakeMailflare
	url  string
	cert tls.Certificate
	addr string
}

func start(t *testing.T) *harness {
	previous := checkEvery
	checkEvery = 20 * time.Millisecond
	t.Cleanup(func() { checkEvery = previous })
	fake := &fakeMailflare{key: testKey, mails: map[string]*fakeMail{}, blobs: map[string]string{}, uids: map[string]map[string]uint32{}, next: map[string]uint32{}}
	server := httptest.NewServer(fake)
	t.Cleanup(server.Close)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	template := &x509.Certificate{SerialNumber: big.NewInt(1), NotAfter: time.Now().Add(time.Hour), DNSNames: []string{"imap.test", "smtp.test"}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{T: t, fake: fake, url: server.URL, cert: tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}}
	h.restart()
	return h
}

// restart is a new container: empty memory and disk, the same Mailflare and UID store.
func (h *harness) restart() {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		h.Fatal(err)
	}
	h.Cleanup(func() { listener.Close() })
	g := &gateway{jmapURL: h.url, uidsURL: h.url + "/uids", cacheDir: h.TempDir(), mailboxes: map[string]*mailbox{}, failures: map[string][]time.Time{}}
	go g.serve(listener, h.cert, "smtp.test")
	h.addr = listener.Addr().String()
}

func (h *harness) dial(name, ip string) *tls.Conn {
	raw, err := net.Dial("tcp", h.addr)
	if err != nil {
		h.Fatal(err)
	}
	fmt.Fprintf(raw, "%s\n", ip)
	return tls.Client(raw, &tls.Config{ServerName: name, InsecureSkipVerify: true})
}

func (h *harness) imap(options *imapclient.Options) *imapclient.Client {
	c := imapclient.New(h.dial("imap.test", "10.0.0.9"), options)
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

func TestRefusesWritesWrongLoginsAndSending(t *testing.T) {
	h := start(t)
	h.fake.put(received("a", "mb~inbox", "one"))
	c := h.login(nil)
	data, _ := c.Select("INBOX", nil).Wait()
	if data == nil || len(data.PermanentFlags) != 0 {
		t.Fatal(data)
	}
	one := imap.SeqSetNum(1)
	appendCmd := c.Append("INBOX", 1, nil)
	appendCmd.Write([]byte("x"))
	appendCmd.Close()
	_, appendErr := appendCmd.Wait()
	_, copyErr := c.Copy(one, "Trash").Wait()
	_, moveErr := c.Move(one, "Trash").Wait()
	for what, err := range map[string]error{
		"store":  c.Store(one, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(),
		"append": appendErr, "copy": copyErr, "move": moveErr,
		"expunge": c.Expunge().Close(), "delete": c.Delete("Trash").Wait(), "create": c.Create("New", nil).Wait(),
	} {
		if err == nil {
			t.Errorf("%s was accepted", what)
		}
	}
	if got := h.uids(c, "INBOX"); len(got) != 1 {
		t.Fatal(got)
	}

	for _, login := range [][2]string{{testAddress, "0000000000000000"}, {testAddress, "account password"}, {"nobody@viding.test", testKey}} {
		if err := h.imap(nil).Login(login[0], login[1]).Wait(); err == nil {
			t.Errorf("logged in as %v", login)
		}
	}

	client, err := smtp.NewClient(h.dial("smtp.test", "10.0.0.9"), "smtp.test")
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Auth(smtp.PlainAuth("", testAddress, testKey, "smtp.test")); err != nil {
		t.Fatal(err)
	}
	if client.Mail(testAddress) == nil {
		t.Fatal("SMTP accepted a sender")
	}

	for range failuresPerAccount {
		h.imap(nil).Login(testAddress, "0000000000000000").Wait()
	}
	if err := h.imap(nil).Login(testAddress, testKey).Wait(); err == nil {
		t.Fatal("no limit on failed logins")
	}
	other := imapclient.New(h.dial("imap.test", "10.0.0.10"), nil)
	defer other.Close()
	if err := other.Login(testAddress, testKey).Wait(); err != nil {
		t.Fatalf("another address is blocked too: %v", err)
	}
}

func TestTraceKeepsSecretsOut(t *testing.T) {
	var out bytes.Buffer
	log.SetOutput(&out)
	defer log.SetOutput(os.Stderr)
	tr := &trace{label: "imap#1", pending: map[string]pendingCommand{}}
	tr.received([]byte("a1 LOGIN \"me@viding.test\" \"sec"))
	tr.received([]byte("ret\"\r\na2 UID FETCH 1:* (FLAGS)\r\na3 UID SEARCH TEXT private\r\n"))
	tr.sent([]byte("* 1 FETCH (BODY[] {20}\r\nzz BAD mail content\r\n)\r\na1 OK done\r\na2 NO [X] refused\r\n"))
	tr.closed()
	got := out.String()
	for _, secret := range []string{"me@", "secret", "private", "mail content"} {
		if strings.Contains(got, secret) {
			t.Errorf("logged %q:\n%s", secret, got)
		}
	}
	for _, want := range []string{"LOGIN -> OK", "UID FETCH 1:* (FLAGS) -> NO [X] refused", "unanswered: [UID SEARCH]"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q:\n%s", want, got)
		}
	}
	for ip, want := range map[string]string{"66.102.6.1": "66.102.*", "[2404:6800:4003::1]": "2404:6800:4003:*", "unknown": ":*"} {
		if network(ip) != want {
			t.Errorf("network(%s) = %s", ip, network(ip))
		}
	}
}
