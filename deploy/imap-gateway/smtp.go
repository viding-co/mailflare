package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"log"
	"slices"
	"strings"
	"time"

	gomessage "github.com/emersion/go-message"
	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-message/textproto"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
)

const (
	maxUploadBytes = 10 << 20 // Mailflare's maxSizeUpload
	maxRecipients  = 50       // Mailflare's limit per message
)

// sentMail remembers a submitted message, so a mail app's retry is not delivered twice and the copy it
// stores in Sent afterwards is recognised: Mailflare files its own.
type sentMail struct {
	at         time.Time
	recipients string
	done       bool
}

// reserve reports whether this message was sent before, or is being sent right now.
func (g *gateway) reserve(key, recipients string) (sent, busy bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for k, mail := range g.sent {
		if time.Since(mail.at) > 24*time.Hour {
			delete(g.sent, k)
		}
	}
	if known, ok := g.sent[key]; ok && known.recipients == recipients {
		return known.done, !known.done
	}
	g.sent[key] = sentMail{at: time.Now(), recipients: recipients}
	return false, false
}

func (g *gateway) settle(key string, ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !ok {
		delete(g.sent, key)
		return
	}
	mail := g.sent[key]
	mail.done = true
	g.sent[key] = mail
}

func (g *gateway) wasSent(key string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.sent[key].done
}

type outgoing struct {
	data            []byte
	from, messageID string
}

// prepare moves recipients that only the SMTP envelope names into a Bcc header, because Mailflare sends
// to whom the message names. Mailflare hides Bcc again when it delivers.
func prepare(raw []byte, recipients []string) (*outgoing, error) {
	body := bufio.NewReader(bytes.NewReader(raw))
	fields, err := textproto.ReadHeader(body)
	if err != nil {
		return nil, &jmapError{Description: "The message header is not readable"}
	}
	header := mail.Header{Header: gomessage.Header{Header: fields}}
	senders, err := header.AddressList("From")
	if err != nil || len(senders) == 0 {
		return nil, &jmapError{Description: "The message has no readable From address"}
	}
	named := map[string]bool{}
	for _, field := range []string{"To", "Cc"} {
		list, err := header.AddressList(field)
		if err != nil {
			return nil, &jmapError{Description: "The " + field + " addresses are not readable"}
		}
		for _, address := range list {
			named[strings.ToLower(address.Address)] = true
		}
	}
	var hidden []*mail.Address
	wanted := map[string]bool{}
	for _, recipient := range recipients {
		if key := strings.ToLower(recipient); !wanted[key] {
			wanted[key] = true
			if !named[key] {
				hidden = append(hidden, &mail.Address{Address: recipient})
			}
		}
	}
	for address := range named {
		if !wanted[address] {
			// Mailflare would mail this person although the app did not ask for it.
			return nil, &jmapError{Description: "The message names recipients it is not being sent to"}
		}
	}
	header.Del("Bcc")
	if hidden != nil {
		header.SetAddressList("Bcc", hidden)
	}
	var out bytes.Buffer
	if err := textproto.WriteHeader(&out, header.Header.Header); err != nil {
		return nil, err
	}
	if _, err := out.ReadFrom(body); err != nil {
		return nil, err
	}
	return &outgoing{data: out.Bytes(), from: senders[0].Address, messageID: strings.TrimSpace(header.Get("Message-Id"))}, nil
}

type smtpSession struct {
	gateway    *gateway
	ip         string
	client     *client
	mailbox    *mailbox
	recipients []string
}

func (s *smtpSession) Reset()                   { s.recipients = nil }
func (s *smtpSession) Logout() error            { return nil }
func (s *smtpSession) AuthMechanisms() []string { return []string{sasl.Plain, sasl.Login} }

func (s *smtpSession) Auth(mech string) (sasl.Server, error) {
	login := func(username, password string) error {
		c, m, err := s.gateway.login("smtp "+mech, s.ip, username, password)
		if errors.Is(err, errAuth) {
			return smtp.ErrAuthFailed
		} else if err != nil {
			return smtpError(err)
		}
		s.client, s.mailbox = c, m
		return nil
	}
	switch mech {
	case sasl.Plain:
		return sasl.NewPlainServer(func(_, username, password string) error { return login(username, password) }), nil
	case sasl.Login:
		return &loginServer{login: login}, nil
	}
	return nil, smtp.ErrAuthUnknownMechanism
}

func (s *smtpSession) Mail(string, *smtp.MailOptions) error {
	if s.client == nil {
		return smtp.ErrAuthRequired
	}
	s.recipients = nil
	return nil
}

func (s *smtpSession) Rcpt(to string, _ *smtp.RcptOptions) error {
	s.recipients = append(s.recipients, to)
	return nil
}

func (s *smtpSession) Data(r io.Reader) error {
	raw, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	err = s.send(raw)
	if err != nil {
		log.Printf("smtp message from %s not sent: %v", network(s.ip), err)
		return smtpError(err)
	}
	log.Printf("smtp message from %s sent, %d recipients, %d bytes", network(s.ip), len(s.recipients), len(raw))
	return nil
}

func (s *smtpSession) send(raw []byte) error {
	message, err := prepare(raw, s.recipients)
	if err != nil {
		return err
	}
	if message.messageID == "" {
		message.messageID = fmt.Sprint(time.Now().UnixNano())
	}
	recipients := make([]string, len(s.recipients))
	for i, recipient := range s.recipients {
		recipients[i] = strings.ToLower(recipient)
	}
	slices.Sort(recipients)
	key := s.mailbox.sentKey(message.messageID)
	sent, busy := s.gateway.reserve(key, strings.Join(recipients, " "))
	if sent {
		log.Print("smtp message was sent before, not sending it again")
		return nil
	} else if busy {
		return errors.New("this message is still being sent")
	}
	err = s.mailbox.send(s.client, message)
	s.gateway.settle(key, err == nil)
	return err
}

func smtpError(err error) error {
	var refused *jmapError
	switch {
	case errors.Is(err, errUnconfirmed):
		// A permanent error, so the app does not retry on its own what may have been delivered.
		return &smtp.SMTPError{Code: 554, EnhancedCode: smtp.EnhancedCode{5, 4, 0}, Message: "Mailflare did not confirm. Look in Sent before you send this again"}
	case errors.As(err, &refused):
		return &smtp.SMTPError{Code: 554, EnhancedCode: smtp.EnhancedCode{5, 7, 1}, Message: refused.Error()}
	case errors.Is(err, errAuth):
		return smtp.ErrAuthFailed
	}
	return &smtp.SMTPError{Code: 451, EnhancedCode: smtp.EnhancedCode{4, 4, 0}, Message: "Mailflare is not reachable, try again"}
}

// loginServer is AUTH LOGIN, which go-sasl only ships for clients and some Outlook versions need.
type loginServer struct {
	login    func(username, password string) error
	step     int
	username string
}

func (l *loginServer) Next(response []byte) ([]byte, bool, error) {
	l.step++
	switch {
	case l.step == 1 && response == nil:
		return []byte("Username:"), false, nil
	case l.step <= 2 && l.username == "":
		l.step, l.username = 2, string(response)
		return []byte("Password:"), false, nil
	case l.step == 3:
		return nil, true, l.login(l.username, string(response))
	}
	return nil, false, errors.New("unexpected AUTH LOGIN response")
}
