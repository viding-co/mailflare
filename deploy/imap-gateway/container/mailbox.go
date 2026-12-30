package main

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
)

// checkEvery limits how often one app password asks Mailflare for news. It is also how long a
// revoked app password keeps an open connection alive.
var checkEvery = 15 * time.Second

// message is one email in one folder. Everything except flags is immutable: IMAP promises that a
// UID always names the same bytes, so an edited draft becomes a new message with a new key.
type message struct {
	id, key string
	uid     imap.UID
	date    time.Time
	flags   []imap.Flag // guarded by mailbox.mu; replaced, never changed in place
}

type folder struct {
	id, name    string
	role        string
	uidValidity uint32
	uidNext     imap.UID
	messages    []*message // ascending UID
	tracker     *imapserver.MailboxTracker
}

type entry struct {
	folder  string
	message message
}

// mailbox mirrors the index (not the content) of one Mailflare mailbox, shared by its connections.
type mailbox struct {
	accountID, id string
	uidsURL       string
	cacheDir      string

	syncMu  sync.Mutex // serialises network syncs; guards state, entries and checked
	state   string
	entries map[string]entry
	checked map[string]time.Time

	mu      sync.Mutex // guards folders and what they hold
	folders []*folder
}

// refresh asks Mailflare whether anything changed, at most once per checkEvery for each app password.
func (m *mailbox) refresh(c *client) error {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()
	// A little under checkEvery, or a ticker of that period would skip every second turn.
	started := time.Now()
	if m.state != "" && started.Sub(m.checked[c.key]) < checkEvery*9/10 {
		return nil
	}
	session, err := c.session()
	if err != nil {
		return err
	}
	if session.State != m.state {
		if err := m.sync(c); err != nil {
			return err
		}
	}
	m.checked[c.key] = started
	return nil
}

func (m *mailbox) sync(c *client) error {
	folders, err := m.loadFolders(c)
	if err != nil {
		return err
	}
	roles := map[string]string{}
	for _, f := range folders {
		roles[f.id] = f.role
	}
	entries, state := m.entries, ""
	if m.state != "" {
		entries, state, err = m.loadChanges(c, roles)
	}
	if m.state == "" || errors.Is(err, errCannotChanges) {
		entries, state, err = m.loadAll(c, roles)
	}
	if err != nil {
		return err
	}
	if err := m.apply(folders, entries); err != nil {
		return err
	}
	m.entries, m.state = entries, state
	return nil
}

func (m *mailbox) loadFolders(c *client) ([]*folder, error) {
	var answer struct {
		List []jmapMailbox `json:"list"`
	}
	if err := c.call("Mailbox/get", map[string]any{"ids": nil}, &answer); err != nil {
		return nil, err
	}
	var folders []*folder
	used := map[string]bool{}
	for _, item := range answer.List {
		if text(item.ParentID) != m.id {
			continue
		}
		f := &folder{id: item.ID, name: strings.ReplaceAll(item.Name, "/", "_"), role: text(item.Role)}
		if f.role == "inbox" {
			f.name = "INBOX"
		}
		// System folders come first, so a user folder with the same name is the one renamed.
		for base, n := f.name, 2; used[strings.ToLower(f.name)]; n++ {
			f.name = fmt.Sprintf("%s (%d)", base, n)
		}
		used[strings.ToLower(f.name)] = true
		folders = append(folders, f)
	}
	return folders, nil
}

// loadAll lists the whole mailbox. Paging by offset can skip a message when mail moves meanwhile, so
// it only trusts a listing during which the state stood still.
func (m *mailbox) loadAll(c *client, roles map[string]string) (map[string]entry, string, error) {
	for range 5 {
		entries, state, steady := map[string]entry{}, "", true
		for position := 0; steady; {
			var page struct {
				QueryState string   `json:"queryState"`
				IDs        []string `json:"ids"`
			}
			err := c.call("Email/query", map[string]any{
				"filter":   map[string]any{"inMailbox": m.id},
				"sort":     []any{map[string]any{"property": "receivedAt", "isAscending": true}},
				"position": position, "limit": 200,
			}, &page)
			if err != nil {
				return nil, "", err
			}
			if state == "" {
				state = page.QueryState
			}
			steady = page.QueryState == state
			if len(page.IDs) == 0 {
				break
			}
			if err := m.describe(c, page.IDs, roles, entries); err != nil {
				return nil, "", err
			}
			position += len(page.IDs)
		}
		if steady {
			return entries, state, nil
		}
	}
	return nil, "", errors.New("mailbox kept changing while it was listed")
}

func (m *mailbox) loadChanges(c *client, roles map[string]string) (map[string]entry, string, error) {
	entries := make(map[string]entry, len(m.entries))
	for id, e := range m.entries {
		entries[id] = e
	}
	state := m.state
	for {
		var page struct {
			NewState       string   `json:"newState"`
			HasMoreChanges bool     `json:"hasMoreChanges"`
			Created        []string `json:"created"`
			Updated        []string `json:"updated"`
			Destroyed      []string `json:"destroyed"`
		}
		if err := c.call("Email/changes", map[string]any{"sinceState": state, "maxChanges": 200}, &page); err != nil {
			return nil, "", err
		}
		changed := append(page.Created, page.Updated...)
		for _, id := range append(changed, page.Destroyed...) {
			delete(entries, id)
		}
		if err := m.describe(c, changed, roles, entries); err != nil {
			return nil, "", err
		}
		state = page.NewState
		if !page.HasMoreChanges {
			return entries, state, nil
		}
	}
}

// describe adds the emails that are in one of this mailbox's folders to entries.
func (m *mailbox) describe(c *client, ids []string, roles map[string]string, entries map[string]entry) error {
	emails, err := c.emails(ids, []string{"mailboxIds", "keywords", "receivedAt", "messageId"}, false)
	if err != nil {
		return err
	}
	var drafts []string
	for _, email := range emails {
		for folderID := range email.MailboxIDs {
			role, ok := roles[folderID]
			if !ok {
				continue
			}
			msg := message{id: email.ID, key: email.ID, date: email.ReceivedAt}
			for keyword, flag := range map[string]imap.Flag{"$seen": imap.FlagSeen, "$flagged": imap.FlagFlagged, "$draft": imap.FlagDraft} {
				if email.Keywords[keyword] {
					msg.flags = append(msg.flags, flag)
				}
			}
			slices.Sort(msg.flags)
			switch role {
			case "sent":
				// The Message-ID is only known once the provider accepted the mail.
				msg.key += "#" + strings.Join(email.MessageID, " ")
			case "drafts":
				drafts = append(drafts, email.ID)
			}
			entries[email.ID] = entry{folder: folderID, message: msg}
		}
	}
	if len(drafts) == 0 {
		return nil
	}
	contents, err := c.emails(drafts, composeProperties, true)
	if err != nil {
		return err
	}
	for _, email := range contents {
		data, err := json.Marshal(email)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		e := entries[email.ID]
		e.message.key += "#" + hex.EncodeToString(sum[:12])
		entries[email.ID] = e
	}
	return nil
}

type uidRequest struct {
	Folder string   `json:"folder"`
	Keys   []string `json:"keys"`
}

type uidAnswer struct {
	UIDValidity uint32     `json:"uidValidity"`
	UIDNext     imap.UID   `json:"uidNext"`
	UIDs        []imap.UID `json:"uids"`
}

// assignUIDs keeps the UID of every key it has seen in a folder and gives new keys the next numbers.
func (m *mailbox) assignUIDs(requests []uidRequest) ([]uidAnswer, error) {
	body, err := json.Marshal(requests)
	if err != nil {
		return nil, err
	}
	res, err := httpClient.Post(m.uidsURL, "application/json", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("uid store answered %d", res.StatusCode)
	}
	var answers []uidAnswer
	if err := json.NewDecoder(res.Body).Decode(&answers); err != nil {
		return nil, err
	}
	if len(answers) != len(requests) {
		return nil, errors.New("uid store answered for the wrong number of folders")
	}
	for i, answer := range answers {
		if len(answer.UIDs) != len(requests[i].Keys) {
			return nil, errors.New("uid store answered for the wrong number of messages")
		}
	}
	return answers, nil
}

// apply makes the folders match entries and queues the differences for open connections.
func (m *mailbox) apply(loaded []*folder, entries map[string]entry) error {
	wanted := map[string][]message{}
	for _, e := range entries {
		wanted[e.folder] = append(wanted[e.folder], e.message)
	}
	requests := make([]uidRequest, len(loaded))
	for i, f := range loaded {
		slices.SortFunc(wanted[f.id], func(a, b message) int {
			return cmp.Or(a.date.Compare(b.date), strings.Compare(a.id, b.id))
		})
		keys := make([]string, len(wanted[f.id]))
		for j, msg := range wanted[f.id] {
			keys[j] = msg.key
		}
		requests[i] = uidRequest{Folder: m.accountID + "/" + f.id, Keys: keys}
	}
	answers, err := m.assignUIDs(requests)
	if err != nil {
		return err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	current := map[string]*folder{}
	for _, f := range m.folders {
		current[f.id] = f
	}
	for i, f := range loaded {
		if old := current[f.id]; old != nil {
			old.name = f.name
			loaded[i] = old
			delete(current, f.id)
		} else {
			f.tracker = imapserver.NewMailboxTracker(0)
		}
		loaded[i].uidValidity, loaded[i].uidNext = answers[i].UIDValidity, answers[i].UIDNext
		messages := wanted[f.id]
		for j := range messages {
			messages[j].uid = answers[i].UIDs[j]
		}
		loaded[i].update(messages)
	}
	for _, gone := range current {
		gone.update(nil)
	}
	m.folders = loaded
	return nil
}

func (f *folder) update(wanted []message) {
	byUID := make(map[imap.UID]*message, len(wanted))
	for i := range wanted {
		byUID[wanted[i].uid] = &wanted[i]
	}
	for i := len(f.messages) - 1; i >= 0; i-- {
		old := f.messages[i]
		now := byUID[old.uid]
		if now == nil {
			f.messages = slices.Delete(f.messages, i, i+1)
			f.tracker.QueueExpunge(uint32(i) + 1)
			continue
		}
		delete(byUID, old.uid)
		if !slices.Equal(old.flags, now.flags) {
			old.flags = now.flags
			f.tracker.QueueMessageFlags(uint32(i)+1, old.uid, now.flags, nil)
		}
	}
	if len(byUID) == 0 {
		return
	}
	for _, msg := range byUID {
		f.messages = append(f.messages, msg)
	}
	slices.SortFunc(f.messages, func(a, b *message) int { return cmp.Compare(a.uid, b.uid) })
	f.tracker.QueueNumMessages(uint32(len(f.messages)))
}

func (m *mailbox) find(name string) *folder {
	for _, f := range m.folders {
		if f.name == name || f.role == "inbox" && strings.EqualFold(name, "INBOX") {
			return f
		}
	}
	return nil
}

// raw returns the full message, from disk when it was read before.
// shortcut: the cache is never trimmed; add eviction before mailboxes near the 2 GB disk use this.
func (m *mailbox) raw(c *client, msg *message) ([]byte, error) {
	sum := sha256.Sum256([]byte(m.accountID + "/" + msg.key))
	path := filepath.Join(m.cacheDir, hex.EncodeToString(sum[:]))
	if data, err := os.ReadFile(path); err == nil {
		return data, nil
	}
	data, err := c.blob("msg~" + msg.id)
	if err != nil {
		return nil, err
	}
	data = toCRLF(data)
	if isRebuilt(data) {
		emails, err := c.emails([]string{msg.id}, composeProperties, true)
		if err != nil {
			return nil, err
		}
		if len(emails) == 0 {
			return nil, errGone
		}
		if data, err = compose(&emails[0], c.blob); err != nil {
			return nil, err
		}
	}
	if err := writeFile(path, data); err != nil {
		log.Printf("message cache: %v", err)
	}
	return data, nil
}

// writeFile replaces path in one step, so a reader never sees half a message.
func writeFile(path string, data []byte) error {
	temp, err := os.CreateTemp(filepath.Dir(path), "part-")
	if err != nil {
		return err
	}
	_, err = temp.Write(data)
	if err = errors.Join(err, temp.Close()); err == nil {
		err = os.Rename(temp.Name(), path)
	}
	if err != nil {
		os.Remove(temp.Name())
	}
	return err
}
