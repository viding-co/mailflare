package main

import (
	"errors"
	"io"
	"log"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-message/mail"
)

const maxObjectsInSet = 100 // Mailflare's limit per request

var errUnconfirmed = errors.New("mailflare did not confirm the submission")

// set changes and destroys emails, then brings the index up to date so the client sees the result at once.
// Mailflare moves a destroyed email to Trash, and removes it for good from Trash and Drafts.
// The caller holds syncMu.
func (m *mailbox) set(c *client, update map[string]any, destroy []string) error {
	var problem error
	run := func(args map[string]any) {
		var answer struct {
			NotUpdated   map[string]*jmapError `json:"notUpdated"`
			NotDestroyed map[string]*jmapError `json:"notDestroyed"`
		}
		if err := c.call("Email/set", args, &answer); err != nil {
			problem = err
		}
		for _, refused := range []map[string]*jmapError{answer.NotUpdated, answer.NotDestroyed} {
			for _, reason := range refused {
				if reason.Type != "notFound" { // Gone already; the sync below reports it.
					problem = reason
				}
			}
		}
	}
	for ids := range slices.Chunk(slices.Collect(maps.Keys(update)), maxObjectsInSet) {
		part := map[string]any{}
		for _, id := range ids {
			part[id] = update[id]
		}
		run(map[string]any{"update": part})
	}
	for ids := range slices.Chunk(destroy, maxObjectsInSet) {
		run(map[string]any{"destroy": ids})
	}
	if err := m.sync(c); err != nil {
		log.Printf("sync after a change: %v", err) // The change is made; the next refresh catches up.
	}
	return problem
}

func (m *mailbox) folderWithRole(role string) *folder {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, f := range m.folders {
		if f.role == role {
			return f
		}
	}
	return nil
}

func (m *mailbox) sentKey(messageID string) string { return m.accountID + "/" + m.id + " " + messageID }

// importDraft stores an uploaded message in Drafts, the only folder Mailflare accepts new mail in.
func (m *mailbox) importDraft(c *client, blobID string, keywords map[string]bool, date time.Time) (string, error) {
	drafts := m.folderWithRole("drafts")
	if drafts == nil {
		return "", &jmapError{Description: "This mailbox has no Drafts folder"}
	}
	email := map[string]any{"blobId": blobID, "mailboxIds": map[string]bool{drafts.id: true}, "keywords": keywords}
	if !date.IsZero() {
		email["receivedAt"] = date.UTC().Format(time.RFC3339)
	}
	var answer struct {
		Created    map[string]struct{ ID string } `json:"created"`
		NotCreated map[string]*jmapError          `json:"notCreated"`
	}
	if err := c.call("Email/import", map[string]any{"emails": map[string]any{"draft": email}}, &answer); err != nil {
		return "", err
	}
	if refused := answer.NotCreated["draft"]; refused != nil {
		return "", refused
	}
	if answer.Created["draft"].ID == "" {
		return "", errors.New("Email/import answered without an id")
	}
	return answer.Created["draft"].ID, nil
}

// send hands a message to Mailflare, which delivers it and files the copy in Sent. It holds syncMu, so
// open connections never see the draft it passes through.
func (m *mailbox) send(c *client, message *outgoing) error {
	blobID, err := c.upload(message.data)
	if err != nil {
		return err
	}
	m.syncMu.Lock()
	defer m.syncMu.Unlock()
	var identities struct {
		List []struct{ ID, Email string } `json:"list"`
	}
	if err := c.call("Identity/get", map[string]any{"ids": nil}, &identities); err != nil {
		return err
	}
	identity := ""
	for _, item := range identities.List {
		if strings.HasPrefix(item.ID, m.id+"~") && strings.EqualFold(item.Email, message.from) {
			identity = item.ID
		}
	}
	if identity == "" {
		return &jmapError{Description: "This account may not send as " + message.from}
	}
	draft, err := m.importDraft(c, blobID, map[string]bool{"$seen": true}, time.Time{})
	if err != nil {
		return err
	}
	var answer struct {
		Created    map[string]any        `json:"created"`
		NotCreated map[string]*jmapError `json:"notCreated"`
	}
	create := map[string]any{"message": map[string]any{"emailId": draft, "identityId": identity}}
	if err := c.call("EmailSubmission/set", map[string]any{"create": create}, &answer); err != nil {
		log.Printf("submission: %v", err)
		return errUnconfirmed
	}
	if refused := answer.NotCreated["message"]; refused != nil {
		m.set(c, nil, []string{draft})
		return refused
	}
	if answer.Created["message"] == nil {
		return errUnconfirmed
	}
	if err := m.sync(c); err != nil {
		log.Printf("sync after sending: %v", err)
	}
	return nil
}

func hasFlag(flags []imap.Flag, flag imap.Flag) bool {
	return slices.ContainsFunc(flags, func(f imap.Flag) bool { return strings.EqualFold(string(f), string(flag)) })
}

func imapError(err error) error {
	var refused *jmapError
	if errors.As(err, &refused) {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeNoPerm, Text: refused.Error()}
	} else if err != nil {
		log.Printf("imap change: %v", err)
		return errBusy
	}
	return nil
}

func (s *session) Store(w *imapserver.FetchWriter, numSet imap.NumSet, flags *imap.StoreFlags, _ *imap.StoreOptions) error {
	if s.readOnly {
		return errReadOnly
	}
	update, deleted := map[string]any{}, map[string]bool{}
	for _, item := range s.pick(numSet) {
		// Mailflare has no place for other flags, such as \Answered; PERMANENTFLAGS says so.
		change := func(flag imap.Flag) (on, changed bool) {
			has, named := hasFlag(item.flags, flag), hasFlag(flags.Flags, flag)
			switch flags.Op {
			case imap.StoreFlagsAdd:
				on = has || named
			case imap.StoreFlagsDel:
				on = has && !named
			default:
				on = named
			}
			return on, on != has
		}
		patch := map[string]any{}
		for keyword, flag := range map[string]imap.Flag{"$seen": imap.FlagSeen, "$flagged": imap.FlagFlagged} {
			if on, changed := change(flag); changed && on {
				patch["keywords/"+keyword] = true
			} else if changed {
				patch["keywords/"+keyword] = nil
			}
		}
		if len(patch) > 0 {
			update[item.message.id] = patch
		}
		if on, changed := change(imap.FlagDeleted); changed {
			deleted[item.message.id] = on
		}
	}
	if len(update)+len(deleted) > 0 {
		if err := imapError(s.mailbox.changeFlags(s.client, update, deleted)); err != nil {
			return err
		}
	}
	if flags.Silent {
		return nil
	}
	return s.Fetch(w, numSet, &imap.FetchOptions{Flags: true})
}

func (m *mailbox) changeFlags(c *client, update map[string]any, deleted map[string]bool) error {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()
	for id, on := range deleted {
		if on {
			m.deleted[id] = true
		} else {
			delete(m.deleted, id)
		}
	}
	if len(update) > 0 {
		return m.set(c, update, nil)
	}
	return m.apply(slices.Clone(m.folders), m.entries)
}

// Expunge removes what the client marked \Deleted. Outside Trash and Drafts that only means a move to
// Trash, so mail is never lost in one step. It asks for that move by name: "destroy" would be final for a
// message that someone moved to Trash in the browser a moment ago.
func (s *session) Expunge(_ *imapserver.ExpungeWriter, uids *imap.UIDSet) error {
	if s.readOnly {
		return errReadOnly
	}
	var ids []string
	for _, item := range s.pick(nil) {
		if hasFlag(item.flags, imap.FlagDeleted) && (uids == nil || uids.Contains(item.message.uid)) {
			ids = append(ids, item.message.id)
		}
	}
	if ids == nil {
		return nil
	}
	m := s.mailbox
	m.syncMu.Lock()
	defer m.syncMu.Unlock()
	for _, id := range ids {
		delete(m.deleted, id) // or it would arrive in Trash marked for removal
	}
	if s.folder.role == "trash" || s.folder.role == "drafts" {
		return imapError(m.set(s.client, nil, ids))
	}
	trash := m.folderWithRole("trash")
	if trash == nil {
		return imapError(&jmapError{Description: "This mailbox has no Trash folder"})
	}
	update := map[string]any{}
	for _, id := range ids {
		update[id] = map[string]any{"mailboxIds": map[string]bool{trash.id: true}}
	}
	return imapError(m.set(s.client, update, nil))
}

func (s *session) Move(_ *imapserver.MoveWriter, numSet imap.NumSet, dest string) error {
	if s.readOnly {
		return errReadOnly
	}
	m := s.mailbox
	m.mu.Lock()
	target := m.find(dest)
	m.mu.Unlock()
	if target == nil {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeTryCreate, Text: "No such mailbox"}
	}
	items := s.pick(numSet)
	if target == s.folder || len(items) == 0 {
		return nil
	}
	m.syncMu.Lock()
	defer m.syncMu.Unlock()
	update := map[string]any{}
	for _, item := range items {
		update[item.message.id] = map[string]any{"mailboxIds": map[string]bool{target.id: true}}
		delete(m.deleted, item.message.id)
	}
	return imapError(m.set(s.client, update, nil))
}

// Copy moves: Mailflare keeps a message in one folder. Apps without MOVE copy, mark \Deleted and expunge,
// and after this the last two steps find nothing left to do.
func (s *session) Copy(numSet imap.NumSet, dest string) (*imap.CopyData, error) {
	return nil, s.Move(nil, numSet, dest)
}

func (s *session) AppendLimit() uint32 { return maxUploadBytes }

func (s *session) Append(name string, r imap.LiteralReader, options *imap.AppendOptions) (*imap.AppendData, error) {
	raw, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	m := s.mailbox
	m.mu.Lock()
	target := m.find(name)
	m.mu.Unlock()
	switch {
	case target == nil:
		return nil, &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeTryCreate, Text: "No such mailbox"}
	case target.role == "sent":
		if reader, err := mail.CreateReader(strings.NewReader(string(raw))); err == nil && s.gateway.wasSent(m.sentKey(strings.TrimSpace(reader.Header.Get("Message-Id")))) {
			return nil, nil // Mailflare filed its own copy when it sent this.
		}
		return nil, imapError(&jmapError{Description: "Sent only holds mail that Mailflare sent"})
	case target.role != "drafts":
		return nil, imapError(&jmapError{Description: "Mailflare only accepts new messages in Drafts"})
	}
	blobID, err := s.client.upload(raw)
	if err != nil {
		return nil, imapError(err)
	}
	m.syncMu.Lock()
	defer m.syncMu.Unlock()
	keywords := map[string]bool{}
	if hasFlag(options.Flags, imap.FlagSeen) {
		keywords["$seen"] = true
	}
	if hasFlag(options.Flags, imap.FlagFlagged) {
		keywords["$flagged"] = true
	}
	if _, err := m.importDraft(s.client, blobID, keywords, options.Time); err != nil {
		return nil, imapError(err)
	}
	if err := m.sync(s.client); err != nil {
		log.Printf("sync after a draft: %v", err)
	}
	return nil, nil
}
