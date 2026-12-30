package main

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	gomessage "github.com/emersion/go-message"
	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-message/textproto"
)

var (
	errReadOnly  = &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeNoPerm, Text: "This server is read-only for now"}
	errNoMailbox = &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeNonExistent, Text: "No such mailbox"}
	errBusy      = &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeUnavailable, Text: "Mailflare is not reachable, try again"}
)

var specialUse = map[string]imap.MailboxAttr{
	"sent": imap.MailboxAttrSent, "drafts": imap.MailboxAttrDrafts, "archive": imap.MailboxAttrArchive,
	"junk": imap.MailboxAttrJunk, "trash": imap.MailboxAttrTrash,
}

type session struct {
	gateway *gateway
	conn    *imapserver.Conn
	ip      string
	client  *client
	mailbox *mailbox
	folder  *folder
	view    *imapserver.SessionTracker
}

var _ imapserver.SessionNamespace = (*session)(nil)

func (s *session) Login(username, password string) error {
	c, m, err := s.gateway.login(s.ip, username, password)
	if errors.Is(err, errAuth) {
		return imapserver.ErrAuthFailed
	} else if err == nil {
		err = m.refresh(c)
	}
	if err != nil {
		log.Printf("imap login: %v", err)
		return errBusy
	}
	s.client, s.mailbox = c, m
	return nil
}

func (s *session) Close() error {
	if s.view != nil {
		s.view.Close()
		s.view = nil
	}
	return nil
}

func (s *session) Unselect() error { return s.Close() }

// refresh drops the connection when the app password was revoked. Other failures keep the last known
// index: the client sees no news, which beats losing the connection over a hiccup.
func (s *session) refresh() error {
	err := s.mailbox.refresh(s.client)
	if errors.Is(err, errAuth) {
		s.conn.Bye("App password no longer valid")
		return err
	}
	if err != nil {
		log.Printf("refresh: %v", err)
	}
	return nil
}

func (s *session) Select(name string, _ *imap.SelectOptions) (*imap.SelectData, error) {
	if err := s.refresh(); err != nil {
		return nil, err
	}
	s.mailbox.mu.Lock()
	defer s.mailbox.mu.Unlock()
	f := s.mailbox.find(name)
	if f == nil {
		return nil, errNoMailbox
	}
	s.folder, s.view = f, f.tracker.NewSession()
	return &imap.SelectData{
		Flags:       []imap.Flag{imap.FlagSeen, imap.FlagAnswered, imap.FlagFlagged, imap.FlagDeleted, imap.FlagDraft},
		NumMessages: uint32(len(f.messages)),
		UIDNext:     f.uidNext,
		UIDValidity: f.uidValidity,
		ReadOnly:    true,
	}, nil
}

func (s *session) List(w *imapserver.ListWriter, ref string, patterns []string, options *imap.ListOptions) error {
	if len(patterns) == 0 {
		return w.WriteList(&imap.ListData{Attrs: []imap.MailboxAttr{imap.MailboxAttrNoSelect}, Delim: '/'})
	}
	if err := s.refresh(); err != nil {
		return err
	}
	s.mailbox.mu.Lock()
	defer s.mailbox.mu.Unlock()
	for _, f := range s.mailbox.folders {
		if !slices.ContainsFunc(patterns, func(p string) bool { return imapserver.MatchList(f.name, '/', ref, p) }) {
			continue
		}
		data := &imap.ListData{Mailbox: f.name, Delim: '/', Attrs: []imap.MailboxAttr{imap.MailboxAttrHasNoChildren}}
		if use := specialUse[f.role]; use != "" {
			data.Attrs = append(data.Attrs, use)
		} else if options.SelectSpecialUse {
			continue
		}
		if err := w.WriteList(data); err != nil {
			return err
		}
	}
	return nil
}

func (s *session) Status(name string, options *imap.StatusOptions) (*imap.StatusData, error) {
	if err := s.refresh(); err != nil {
		return nil, err
	}
	s.mailbox.mu.Lock()
	defer s.mailbox.mu.Unlock()
	f := s.mailbox.find(name)
	if f == nil {
		return nil, errNoMailbox
	}
	data := &imap.StatusData{Mailbox: name}
	if options.NumMessages {
		n := uint32(len(f.messages))
		data.NumMessages = &n
	}
	if options.NumUnseen {
		var n uint32
		for _, msg := range f.messages {
			if !slices.Contains(msg.flags, imap.FlagSeen) {
				n++
			}
		}
		data.NumUnseen = &n
	}
	if options.NumRecent {
		data.NumRecent = new(uint32)
	}
	if options.UIDNext {
		data.UIDNext = f.uidNext
	}
	if options.UIDValidity {
		data.UIDValidity = f.uidValidity
	}
	return data, nil
}

func (s *session) Namespace() (*imap.NamespaceData, error) {
	return &imap.NamespaceData{Personal: []imap.NamespaceDescriptor{{Delim: '/'}}}, nil
}

func (s *session) Poll(w *imapserver.UpdateWriter, allowExpunge bool) error {
	if s.view == nil {
		return nil
	}
	if err := s.refresh(); err != nil {
		return err
	}
	return s.view.Poll(w, allowExpunge)
}

func (s *session) Idle(w *imapserver.UpdateWriter, stop <-chan struct{}) error {
	done := make(chan struct{})
	defer close(done)
	go func() {
		ticker := time.NewTicker(checkEvery)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if s.refresh() != nil {
					return
				}
			}
		}
	}()
	if s.view == nil {
		<-stop
		return nil
	}
	return s.view.Idle(w, stop)
}

type selected struct {
	seq     uint32 // as this client counts; 0 when it does not know the message yet
	message *message
	flags   []imap.Flag
}

// pick resolves a number set against what this client has been told so far.
func (s *session) pick(numSet imap.NumSet) []selected {
	s.mailbox.mu.Lock()
	defer s.mailbox.mu.Unlock()
	var last selected
	all := make([]selected, 0, len(s.folder.messages))
	for i, msg := range s.folder.messages {
		if seq := s.view.EncodeSeqNum(uint32(i) + 1); seq != 0 {
			last = selected{seq, msg, msg.flags}
			all = append(all, last)
		}
	}
	if numSet == nil || last.message == nil {
		return all
	}
	return slices.DeleteFunc(all, func(item selected) bool {
		switch set := numSet.(type) {
		case imap.SeqSet:
			return !contains(set, item.seq, last.seq)
		case imap.UIDSet:
			return !containsUID(set, item.message.uid, last.message.uid)
		}
		return true
	})
}

// contains also understands "*", which the library stores as 0: the last message.
func contains(set imap.SeqSet, n, last uint32) bool {
	return slices.ContainsFunc(set, func(r imap.SeqRange) bool { return inRange(r.Start, r.Stop, n, last) })
}

func containsUID(set imap.UIDSet, n, last imap.UID) bool {
	return slices.ContainsFunc(set, func(r imap.UIDRange) bool {
		return inRange(uint32(r.Start), uint32(r.Stop), uint32(n), uint32(last))
	})
}

func inRange(start, stop, n, last uint32) bool {
	if start == 0 {
		start = last
	}
	if stop == 0 {
		stop = last
	}
	return min(start, stop) <= n && n <= max(start, stop)
}

func (s *session) Fetch(w *imapserver.FetchWriter, numSet imap.NumSet, options *imap.FetchOptions) error {
	items := s.pick(numSet)
	needsRaw := options.RFC822Size || options.Envelope || options.BodyStructure != nil ||
		len(options.BodySection)+len(options.BinarySection)+len(options.BinarySectionSize) > 0
	if needsRaw {
		// Fill the disk cache a little ahead; the loop below reads one message at a time.
		slots, stop := make(chan struct{}, 3), make(chan struct{})
		defer close(stop)
		go func() {
			for _, item := range items {
				select {
				case slots <- struct{}{}:
				case <-stop:
					return
				}
				go func() {
					s.mailbox.raw(s.client, item.message)
					<-slots
				}()
			}
		}()
	}
	for _, item := range items {
		var raw []byte
		if needsRaw {
			var err error
			raw, err = s.mailbox.raw(s.client, item.message)
			if errors.Is(err, errGone) {
				continue // Deleted meanwhile; the next poll reports it.
			} else if err != nil {
				log.Printf("fetch: %v", err)
				return errBusy
			}
		}
		if err := write(w.CreateMessage(item.seq), item, raw, options); err != nil {
			return err
		}
	}
	return nil
}

func write(w *imapserver.FetchResponseWriter, item selected, raw []byte, options *imap.FetchOptions) error {
	w.WriteUID(item.message.uid)
	if options.Flags {
		w.WriteFlags(item.flags)
	}
	if options.InternalDate {
		w.WriteInternalDate(item.message.date)
	}
	if options.RFC822Size {
		w.WriteRFC822Size(int64(len(raw)))
	}
	if options.Envelope {
		header, err := textproto.ReadHeader(bufio.NewReader(bytes.NewReader(raw)))
		if err != nil {
			header = textproto.Header{}
		}
		w.WriteEnvelope(imapserver.ExtractEnvelope(header))
	}
	if options.BodyStructure != nil {
		w.WriteBodyStructure(imapserver.ExtractBodyStructure(bytes.NewReader(raw)))
	}
	send := func(wc io.WriteCloser, data []byte) error {
		_, err := wc.Write(data)
		return errors.Join(err, wc.Close())
	}
	for _, section := range options.BodySection {
		data := imapserver.ExtractBodySection(bytes.NewReader(raw), section)
		if err := send(w.WriteBodySection(section, int64(len(data))), data); err != nil {
			return err
		}
	}
	for _, section := range options.BinarySection {
		data := imapserver.ExtractBinarySection(bytes.NewReader(raw), section)
		if err := send(w.WriteBinarySection(section, int64(len(data))), data); err != nil {
			return err
		}
	}
	for _, section := range options.BinarySectionSize {
		w.WriteBinarySectionSize(section, imapserver.ExtractBinarySectionSize(bytes.NewReader(raw), section))
	}
	return w.Close()
}

func (s *session) Search(kind imapserver.NumKind, criteria *imap.SearchCriteria, _ *imap.SearchOptions) (*imap.SearchData, error) {
	items := s.pick(nil)
	data := &imap.SearchData{}
	var seqs imap.SeqSet
	var uids imap.UIDSet
	for _, item := range items {
		q := &query{session: s, item: item, last: items[len(items)-1]}
		if !q.match(criteria) {
			if q.err != nil {
				log.Printf("search: %v", q.err)
				return nil, errBusy
			}
			continue
		}
		n := item.seq
		if kind == imapserver.NumKindUID {
			n = uint32(item.message.uid)
			uids.AddNum(item.message.uid)
		} else {
			seqs.AddNum(n)
		}
		if data.Count == 0 {
			data.Min = n
		}
		data.Max = n
		data.Count++
	}
	if kind == imapserver.NumKindUID {
		data.All = uids
	} else {
		data.All = seqs
	}
	return data, nil
}

// query tests one message against search criteria and loads its content only when they need it.
type query struct {
	session    *session
	item, last selected
	raw        []byte
	err        error
}

func (q *query) entity() *gomessage.Entity {
	if q.raw == nil && q.err == nil {
		q.raw, q.err = q.session.mailbox.raw(q.session.client, q.item.message)
		if errors.Is(q.err, errGone) {
			q.raw, q.err = []byte{}, nil
		}
	}
	entity, _ := gomessage.Read(bytes.NewReader(q.raw))
	if entity == nil {
		entity, _ = gomessage.New(gomessage.Header{}, bytes.NewReader(nil))
	}
	return entity
}

func (q *query) match(criteria *imap.SearchCriteria) bool {
	msg := q.item.message
	for _, set := range criteria.SeqNum {
		if !contains(set, q.item.seq, q.last.seq) {
			return false
		}
	}
	for _, set := range criteria.UID {
		if !containsUID(set, msg.uid, q.last.message.uid) {
			return false
		}
	}
	has := func(flag imap.Flag) bool {
		return slices.ContainsFunc(q.item.flags, func(f imap.Flag) bool { return strings.EqualFold(string(f), string(flag)) })
	}
	if !inDays(msg.date, criteria.Since, criteria.Before) ||
		!all(criteria.Flag, has) || slices.ContainsFunc(criteria.NotFlag, has) {
		return false
	}
	if criteria.Larger != 0 || criteria.Smaller != 0 {
		q.entity()
		size := int64(len(q.raw))
		if criteria.Larger != 0 && size <= criteria.Larger || criteria.Smaller != 0 && size >= criteria.Smaller {
			return false
		}
	}
	for _, field := range criteria.Header {
		header := q.entity().Header
		if !fieldsContain(header.FieldsByKey(field.Key), field.Value) {
			return false
		}
	}
	if !criteria.SentSince.IsZero() || !criteria.SentBefore.IsZero() {
		header := mail.Header{Header: q.entity().Header}
		if date, err := header.Date(); err != nil || !inDays(date, criteria.SentSince, criteria.SentBefore) {
			return false
		}
	}
	if !all(criteria.Text, func(text string) bool { return entityContains(q.entity(), text, true) }) ||
		!all(criteria.Body, func(text string) bool { return entityContains(q.entity(), text, false) }) {
		return false
	}
	for i := range criteria.Not {
		if q.match(&criteria.Not[i]) {
			return false
		}
	}
	for i := range criteria.Or {
		if !q.match(&criteria.Or[i][0]) && !q.match(&criteria.Or[i][1]) {
			return false
		}
	}
	return q.err == nil
}

func all[T any](items []T, ok func(T) bool) bool {
	return !slices.ContainsFunc(items, func(item T) bool { return !ok(item) })
}

// inDays compares calendar days without time zones, as RFC 3501 asks.
func inDays(t, since, before time.Time) bool {
	day := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
	return (since.IsZero() || !day.Before(since)) && (before.IsZero() || day.Before(before))
}

func fieldsContain(fields gomessage.HeaderFields, pattern string) bool {
	for fields.Next() {
		value, _ := fields.Text()
		if strings.Contains(strings.ToLower(value), strings.ToLower(pattern)) {
			return true
		}
	}
	return false
}

func entityContains(e *gomessage.Entity, pattern string, header bool) bool {
	if header && fieldsContain(e.Header.Fields(), pattern) {
		return true
	}
	if parts := e.MultipartReader(); parts != nil {
		for {
			part, err := parts.NextPart()
			if part == nil || err != nil && !gomessage.IsUnknownCharset(err) {
				return false
			}
			if entityContains(part, pattern, header) {
				return true
			}
		}
	}
	if kind, _, _ := e.Header.ContentType(); !strings.HasPrefix(kind, "text/") {
		return false
	}
	body, _ := io.ReadAll(e.Body)
	return strings.Contains(strings.ToLower(string(body)), strings.ToLower(pattern))
}

func (s *session) Create(string, *imap.CreateOptions) error         { return errReadOnly }
func (s *session) Delete(string) error                              { return errReadOnly }
func (s *session) Rename(string, string, *imap.RenameOptions) error { return errReadOnly }
func (s *session) Subscribe(string) error                           { return nil }
func (s *session) Unsubscribe(string) error                         { return errReadOnly }
func (s *session) Expunge(*imapserver.ExpungeWriter, *imap.UIDSet) error {
	return errReadOnly
}
func (s *session) Copy(imap.NumSet, string) (*imap.CopyData, error) { return nil, errReadOnly }
func (s *session) Append(string, imap.LiteralReader, *imap.AppendOptions) (*imap.AppendData, error) {
	return nil, errReadOnly
}
func (s *session) Store(*imapserver.FetchWriter, imap.NumSet, *imap.StoreFlags, *imap.StoreOptions) error {
	return errReadOnly
}
