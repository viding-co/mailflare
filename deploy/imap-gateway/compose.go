package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"strings"

	gomessage "github.com/emersion/go-message"
	"github.com/emersion/go-message/mail"
)

var composeProperties = []string{"receivedAt", "messageId", "inReplyTo", "references", "from", "to", "cc", "bcc", "replyTo", "subject", "bodyValues", "attachments"}

// isRebuilt recognises the stand-in Mailflare serves for mail it keeps no original of (what users
// sent and drafts). That stand-in drops the attachments, so the gateway composes those itself.
func isRebuilt(raw []byte) bool {
	head, _, _ := bytes.Cut(raw, []byte("\r\n\r\n"))
	next := 0
	order := []string{"from", "to", "cc", "subject", "date", "message-id", "in-reply-to", "mime-version", "content-type"}
	for _, line := range strings.Split(string(head), "\r\n") {
		name, _, _ := strings.Cut(strings.ToLower(line), ":")
		for next < len(order) && order[next] != name {
			next++
		}
		if next == len(order) {
			return false
		}
		next++
	}
	return next == len(order) && bytes.HasSuffix(head, []byte("; charset=utf-8"))
}

// toCRLF fixes imported files with bare line feeds, which IMAP does not allow.
func toCRLF(raw []byte) []byte {
	if bytes.Count(raw, []byte("\n")) == bytes.Count(raw, []byte("\r\n")) {
		return raw
	}
	return bytes.ReplaceAll(bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n")), []byte("\n"), []byte("\r\n"))
}

func addresses(list []jmapAddress) []*mail.Address {
	var out []*mail.Address
	for _, a := range list {
		address := &mail.Address{Address: a.Email}
		if a.Name != nil {
			address.Name = *a.Name
		}
		out = append(out, address)
	}
	return out
}

func text(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

type part struct {
	header   gomessage.Header
	content  []byte
	children []*part
}

func (p *part) write(w *gomessage.Writer) error {
	for _, child := range p.children {
		cw, err := w.CreatePart(child.header)
		if err != nil {
			return err
		}
		if err := child.write(cw); err != nil {
			return err
		}
	}
	if p.children == nil {
		if _, err := w.Write(p.content); err != nil {
			return err
		}
	}
	return w.Close()
}

// compose builds the message from its stored fields. The same fields always give the same bytes:
// IMAP clients cache the size, and the copy on disk does not survive a restart.
func compose(email *jmapEmail, blob func(id string) ([]byte, error)) ([]byte, error) {
	multipart := func(kind string, children ...*part) *part {
		sum := sha256.Sum256([]byte(kind + email.ID))
		p := &part{children: children}
		p.header.SetContentType("multipart/"+kind, map[string]string{"boundary": "mf_" + hex.EncodeToString(sum[:12])})
		return p
	}
	var bodies, inline, attached []*part
	for _, body := range [][2]string{{"1", "text/plain"}, {"2", "text/html"}} {
		if value, ok := email.BodyValues[body[0]]; ok {
			p := &part{content: toCRLF([]byte(value.Value))}
			p.header.SetContentType(body[1], map[string]string{"charset": "utf-8"})
			p.header.Set("Content-Transfer-Encoding", "quoted-printable")
			bodies = append(bodies, p)
		}
	}
	if bodies == nil {
		p := &part{}
		p.header.SetContentType("text/plain", map[string]string{"charset": "utf-8"})
		bodies = append(bodies, p)
	}
	for _, a := range email.Attachments {
		content, err := blob(text(a.BlobID))
		if err != nil {
			return nil, err
		}
		kind := a.Type
		// message/* and multipart/* must not be base64 encoded.
		if !strings.Contains(kind, "/") || strings.HasPrefix(kind, "message/") || strings.HasPrefix(kind, "multipart/") {
			kind = "application/octet-stream"
		}
		p := &part{content: content}
		p.header.SetContentType(kind, nil)
		p.header.Set("Content-Transfer-Encoding", "base64")
		isInline := text(a.Disposition) == "inline"
		disposition := "attachment"
		if isInline {
			disposition = "inline"
		}
		p.header.SetContentDisposition(disposition, map[string]string{"filename": text(a.Name)})
		if a.CID != nil {
			p.header.Set("Content-Id", "<"+*a.CID+">")
		}
		if isInline {
			inline = append(inline, p)
		} else {
			attached = append(attached, p)
		}
	}
	root := bodies[0]
	if len(bodies) > 1 {
		root = multipart("alternative", bodies...)
	}
	if inline != nil {
		root = multipart("related", append([]*part{root}, inline...)...)
	}
	if attached != nil {
		root = multipart("mixed", append([]*part{root}, attached...)...)
	}

	header := mail.Header{Header: root.header}
	header.Set("Mime-Version", "1.0")
	if len(email.References) > 0 {
		header.SetMsgIDList("References", email.References)
	}
	if len(email.InReplyTo) > 0 {
		header.SetMsgIDList("In-Reply-To", email.InReplyTo)
	}
	if len(email.MessageID) > 0 {
		header.SetMessageID(email.MessageID[0])
	}
	header.SetDate(email.ReceivedAt.UTC())
	header.SetSubject(text(email.Subject))
	for _, field := range []struct {
		name string
		list []jmapAddress
	}{{"Reply-To", email.ReplyTo}, {"Bcc", email.Bcc}, {"Cc", email.Cc}, {"To", email.To}, {"From", email.From}} {
		if len(field.list) > 0 {
			header.SetAddressList(field.name, addresses(field.list))
		}
	}
	var out bytes.Buffer
	w, err := gomessage.CreateWriter(&out, header.Header)
	if err != nil {
		return nil, err
	}
	if err := root.write(w); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}
