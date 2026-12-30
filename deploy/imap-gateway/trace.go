package main

import (
	"bytes"
	"log"
	"regexp"
	"strings"
	"sync"
	"time"
)

var (
	// Only real commands: lines of an uploaded message pass here too, and must not be logged.
	clientLine = regexp.MustCompile(`^(\S{1,32}) ((?i:CAPABILITY|NOOP|LOGOUT|ID|LOGIN|AUTHENTICATE|ENABLE|SELECT|EXAMINE|CREATE|DELETE|RENAME|SUBSCRIBE|UNSUBSCRIBE|LIST|LSUB|NAMESPACE|STATUS|APPEND|IDLE|CHECK|CLOSE|UNSELECT|EXPUNGE|(?:UID )?(?:SEARCH|FETCH|STORE|COPY|MOVE|EXPUNGE)))(?: (.*))?$`)
	fetchItems = regexp.MustCompile(`^[\d:*,]+ [A-Z(][\w.()\[\]<> :-]*$`)
	serverLine = regexp.MustCompile(`^(\S{1,32}) (OK|NO|BAD)\b(.*)`)
)

// trace logs which IMAP commands a mail app sends and how each one ends. It never logs credentials,
// addresses, search terms or mail: only the command name, plus the item list of FETCH.
type trace struct {
	label string

	mu      sync.Mutex
	pending map[string]pendingCommand // by tag
	in, out []byte                    // unfinished lines
}

type pendingCommand struct {
	name string
	at   time.Time
}

// lines returns the complete lines, keeping the rest for the next call. Long lines are mail content.
func lines(rest *[]byte, data []byte) []string {
	*rest = append(*rest, data...)
	end := bytes.LastIndexByte(*rest, '\n')
	if end < 0 {
		if len(*rest) > 1024 {
			*rest = nil
		}
		return nil
	}
	complete := strings.Split(string((*rest)[:end]), "\r\n")
	*rest = append([]byte(nil), (*rest)[end+1:]...)
	return complete
}

func (t *trace) received(data []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, line := range lines(&t.in, data) {
		match := clientLine.FindStringSubmatch(strings.TrimSuffix(line, "\r"))
		if match == nil {
			continue
		}
		name := strings.ToUpper(match[2])
		if strings.HasSuffix(name, "FETCH") && fetchItems.MatchString(match[3]) {
			name += " " + match[3]
		}
		t.pending[match[1]] = pendingCommand{name, time.Now()}
	}
}

func (t *trace) sent(data []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, line := range lines(&t.out, data) {
		match := serverLine.FindStringSubmatch(strings.TrimSuffix(line, "\r"))
		if match == nil {
			continue
		}
		command, ok := t.pending[match[1]]
		if !ok {
			continue
		}
		delete(t.pending, match[1])
		detail := ""
		if match[2] != "OK" {
			detail = match[3]
		}
		log.Printf("%s %s -> %s%s (%d ms)", t.label, command.name, match[2], detail, time.Since(command.at).Milliseconds())
	}
}

func (t *trace) closed() {
	t.mu.Lock()
	defer t.mu.Unlock()
	unanswered := []string{}
	for _, command := range t.pending {
		unanswered = append(unanswered, command.name)
	}
	log.Printf("%s closed, unanswered: %v", t.label, unanswered)
}
