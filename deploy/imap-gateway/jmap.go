package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

var (
	errAuth          = errors.New("app password refused")
	errGone          = errors.New("message no longer exists")
	errCannotChanges = errors.New("change history not available")
)

const maxMessageBytes = 60 << 20

var httpClient = &http.Client{Timeout: 60 * time.Second}

// client talks JMAP to Mailflare with one app password.
type client struct {
	base, key, accountID string
}

type jmapSession struct {
	State           string            `json:"state"`
	PrimaryAccounts map[string]string `json:"primaryAccounts"`
}

type jmapMailbox struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	ParentID *string `json:"parentId"`
	Role     *string `json:"role"`
}

type jmapAddress struct {
	Name  *string `json:"name"`
	Email string  `json:"email"`
}

type jmapPart struct {
	PartID      *string `json:"partId"`
	BlobID      *string `json:"blobId"`
	Name        *string `json:"name"`
	Type        string  `json:"type"`
	Disposition *string `json:"disposition"`
	CID         *string `json:"cid"`
}

type jmapEmail struct {
	ID         string          `json:"id"`
	MailboxIDs map[string]bool `json:"mailboxIds,omitempty"`
	Keywords   map[string]bool `json:"keywords,omitempty"`
	ReceivedAt time.Time       `json:"receivedAt"`
	MessageID  []string        `json:"messageId"`
	InReplyTo  []string        `json:"inReplyTo"`
	References []string        `json:"references"`
	From       []jmapAddress   `json:"from"`
	To         []jmapAddress   `json:"to"`
	Cc         []jmapAddress   `json:"cc"`
	Bcc        []jmapAddress   `json:"bcc"`
	ReplyTo    []jmapAddress   `json:"replyTo"`
	Subject    *string         `json:"subject"`
	BodyValues map[string]struct {
		Value string `json:"value"`
	} `json:"bodyValues"`
	Attachments []jmapPart `json:"attachments"`
}

// jmapError is Mailflare refusing something for good.
type jmapError struct {
	Type        string `json:"type"`
	Description string `json:"description"`
}

func (e *jmapError) Error() string {
	return strings.Join(strings.Fields(cmp.Or(e.Description, e.Type)), " ")
}

func (c *client) do(method, path, contentType string, body []byte) (*http.Response, error) {
	req, err := http.NewRequest(method, c.base+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("User-Agent", "mailflare-imap-gateway")
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusOK || res.StatusCode == http.StatusCreated {
		return res, nil
	}
	res.Body.Close()
	switch res.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden:
		return nil, errAuth
	case http.StatusNotFound:
		return nil, errGone
	}
	return nil, fmt.Errorf("mailflare answered %s %s with %d", method, path, res.StatusCode)
}

// upload stores a message until an import claims it.
func (c *client) upload(message []byte) (string, error) {
	res, err := c.do("POST", "/jmap/upload/"+url.PathEscape(c.accountID), "message/rfc822", message)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var stored struct {
		BlobID string `json:"blobId"`
	}
	return stored.BlobID, json.NewDecoder(res.Body).Decode(&stored)
}

func (c *client) session() (*jmapSession, error) {
	res, err := c.do("GET", "/jmap/session", "", nil)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var session jmapSession
	return &session, json.NewDecoder(res.Body).Decode(&session)
}

// call runs one JMAP method and decodes its answer into out.
func (c *client) call(method string, args map[string]any, out any) error {
	args["accountId"] = c.accountID
	body, err := json.Marshal(map[string]any{
		"using":       []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"},
		"methodCalls": []any{[]any{method, args, "0"}},
	})
	if err != nil {
		return err
	}
	res, err := c.do("POST", "/jmap/api", "application/json", body)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	var answer struct {
		MethodResponses [][]json.RawMessage `json:"methodResponses"`
	}
	if err := json.NewDecoder(res.Body).Decode(&answer); err != nil {
		return err
	}
	// A submission is followed by a second answer, about the draft it removed.
	if len(answer.MethodResponses) == 0 || len(answer.MethodResponses[0]) < 2 {
		return fmt.Errorf("%s: unexpected answer", method)
	}
	var name string
	if err := json.Unmarshal(answer.MethodResponses[0][0], &name); err != nil {
		return err
	}
	payload := answer.MethodResponses[0][1]
	var failure struct {
		Type string `json:"type"`
	}
	if name == "error" {
		json.Unmarshal(payload, &failure)
		if failure.Type == "cannotCalculateChanges" {
			return errCannotChanges
		}
		return fmt.Errorf("%s: %s", method, failure.Type)
	}
	return json.Unmarshal(payload, out)
}

func (c *client) emails(ids []string, properties []string, bodies bool) ([]jmapEmail, error) {
	var all []jmapEmail
	const batch = 200 // Mailflare's maxObjectsInGet
	for start := 0; start < len(ids); start += batch {
		var answer struct {
			List []jmapEmail `json:"list"`
		}
		args := map[string]any{"ids": ids[start:min(start+batch, len(ids))], "properties": properties, "fetchAllBodyValues": bodies}
		if err := c.call("Email/get", args, &answer); err != nil {
			return nil, err
		}
		all = append(all, answer.List...)
	}
	return all, nil
}

func (c *client) blob(id string) ([]byte, error) {
	res, err := c.do("GET", "/jmap/download/"+url.PathEscape(c.accountID)+"/"+url.PathEscape(id)+"/blob", "", nil)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, maxMessageBytes+1))
	if err == nil && len(data) > maxMessageBytes {
		return nil, fmt.Errorf("blob %s is too large", id)
	}
	return data, err
}
