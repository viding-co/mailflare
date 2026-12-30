// IMAP gateway for Mailflare: serves one Mailflare mailbox per login over IMAP, read-only, by
// translating to JMAP. One TLS port serves IMAP and SMTP, told apart by the TLS server name. SMTP
// only checks the login so mail apps accept the account; it refuses to send.
package main

import (
	"bufio"
	"cmp"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
)

func env(name string) string {
	value := os.Getenv(name)
	if value == "" {
		log.Fatalf("%s is not set", name)
	}
	return value
}

// Mailflare issues 16 letters and digits, shown in groups of four.
var appPassword = regexp.MustCompile(`^[0-9A-Za-z]{16}$`)

type gateway struct {
	jmapURL, uidsURL, cacheDir string

	mu        sync.Mutex
	mailboxes map[string]*mailbox
	// shortcut: forgotten when the container stops; keep it in the Durable Object if passwords ever become guessable.
	failures map[string][]time.Time
}

const (
	failureWindow      = 10 * time.Minute
	failuresPerAccount = 10  // per client address and username
	failuresPerIP      = 100 // higher, because Outlook connects for many people from one address
)

func (g *gateway) recentFailures(key string) int {
	kept := g.failures[key][:0]
	for _, at := range g.failures[key] {
		if time.Since(at) < failureWindow {
			kept = append(kept, at)
		}
	}
	if len(kept) == 0 {
		delete(g.failures, key)
	} else {
		g.failures[key] = kept
	}
	return len(kept)
}

func (g *gateway) blocked(ip, username string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.recentFailures(ip) >= failuresPerIP || g.recentFailures(ip+" "+username) >= failuresPerAccount
}

func (g *gateway) recordFailure(ip, username string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for key := range g.failures {
		g.recentFailures(key)
	}
	g.failures[ip] = append(g.failures[ip], time.Now())
	g.failures[ip+" "+username] = append(g.failures[ip+" "+username], time.Now())
}

// login checks an app password with Mailflare and finds the mailbox the username names.
func (g *gateway) login(ip, username, password string) (*client, *mailbox, error) {
	username = strings.ToLower(strings.TrimSpace(username))
	if g.blocked(ip, username) {
		log.Printf("login refused: too many failures")
		return nil, nil, errAuth
	}
	c, m, err := g.check(username, password)
	if errors.Is(err, errAuth) {
		g.recordFailure(ip, username)
		log.Printf("login refused")
	}
	return c, m, err
}

func (g *gateway) check(username, password string) (*client, *mailbox, error) {
	key := strings.NewReplacer(" ", "", "-", "").Replace(password)
	if !appPassword.MatchString(key) {
		return nil, nil, errAuth
	}
	c := &client{base: g.jmapURL, key: key}
	session, err := c.session()
	if err != nil {
		return nil, nil, err
	}
	c.accountID = session.PrimaryAccounts["urn:ietf:params:jmap:mail"]
	var answer struct {
		List []jmapMailbox `json:"list"`
	}
	if err := c.call("Mailbox/get", map[string]any{"ids": nil}, &answer); err != nil {
		return nil, nil, err
	}
	for _, item := range answer.List {
		// A mailbox is called "address" or "Display name <address>".
		address := strings.TrimSuffix(item.Name[strings.LastIndex(item.Name, "<")+1:], ">")
		if item.ParentID != nil || !strings.EqualFold(address, username) {
			continue
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		id := c.accountID + "/" + item.ID
		if g.mailboxes[id] == nil {
			g.mailboxes[id] = &mailbox{accountID: c.accountID, id: item.ID, uidsURL: g.uidsURL, cacheDir: g.cacheDir, checked: map[string]time.Time{}}
		}
		return c, g.mailboxes[id], nil
	}
	return nil, nil, errAuth
}

// clientConn remembers the address the Worker reported for the client.
type clientConn struct {
	*tls.Conn
	ip    string
	trace *trace // nil for SMTP
}

func (c clientConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if c.trace != nil {
		c.trace.received(p[:n])
	}
	return n, err
}

func (c clientConn) Write(p []byte) (int, error) {
	if c.trace != nil {
		c.trace.sent(p)
	}
	return c.Conn.Write(p)
}

func (c clientConn) Close() error {
	if c.trace != nil {
		c.trace.closed()
	}
	return c.Conn.Close()
}

// network shortens an address to what tells a phone from a mail provider's servers.
func network(ip string) string {
	if parts := strings.SplitN(ip, ".", 3); len(parts) == 3 {
		return parts[0] + "." + parts[1] + ".*"
	}
	return strings.Join(strings.SplitN(strings.Trim(ip, "[]"), ":", 4)[:min(3, strings.Count(ip, ":"))], ":") + ":*"
}

// chanListener hands already accepted connections to a protocol server.
type chanListener struct {
	conns chan net.Conn
	addr  net.Addr
}

func (l *chanListener) Accept() (net.Conn, error) { return <-l.conns, nil }
func (l *chanListener) Close() error              { return nil }
func (l *chanListener) Addr() net.Addr            { return l.addr }

type smtpSession struct {
	gateway *gateway
	ip      string
}

func (s *smtpSession) Reset()                   {}
func (s *smtpSession) Logout() error            { return nil }
func (s *smtpSession) AuthMechanisms() []string { return []string{sasl.Plain, sasl.Login} }

func (s *smtpSession) Auth(mech string) (sasl.Server, error) {
	login := func(username, password string) error {
		_, _, err := s.gateway.login(s.ip, username, password)
		if err == nil {
			return nil
		} else if errors.Is(err, errAuth) {
			return smtp.ErrAuthFailed
		}
		log.Printf("smtp login: %v", err)
		return &smtp.SMTPError{Code: 454, EnhancedCode: smtp.EnhancedCode{4, 7, 0}, Message: "Mailflare is not reachable, try again"}
	}
	switch mech {
	case sasl.Plain:
		return sasl.NewPlainServer(func(_, username, password string) error { return login(username, password) }), nil
	case sasl.Login:
		return &loginServer{login: login}, nil
	}
	return nil, smtp.ErrAuthUnknownMechanism
}

var errNoSending = &smtp.SMTPError{Code: 550, EnhancedCode: smtp.EnhancedCode{5, 7, 1}, Message: "Sending is not enabled on this server yet"}

func (s *smtpSession) Mail(string, *smtp.MailOptions) error { return errNoSending }
func (s *smtpSession) Rcpt(string, *smtp.RcptOptions) error { return errNoSending }
func (s *smtpSession) Data(io.Reader) error {
	return errNoSending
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

// readClientIP reads the line the Worker sends before the client's own bytes. It must not read
// further, because the TLS handshake follows directly.
func readClientIP(conn net.Conn) (string, error) {
	line, err := bufio.NewReaderSize(oneByte{conn}, 16).ReadString('\n')
	if len(line) > 64 {
		return "", errors.New("client address line too long")
	}
	return strings.TrimSpace(line), err
}

type oneByte struct{ net.Conn }

func (r oneByte) Read(p []byte) (int, error) { return r.Conn.Read(p[:1]) }

func (g *gateway) serve(listener net.Listener, cert tls.Certificate, smtpHost string) {
	imapServer := imapserver.New(&imapserver.Options{
		Caps: imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapNamespace: {}, imap.CapSpecialUse: {}},
		// The connection is TLS already, but wrapped, so the library cannot see that.
		InsecureAuth: true,
		NewSession: func(conn *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return &session{gateway: g, conn: conn, ip: conn.NetConn().(clientConn).ip}, nil, nil
		},
	})
	smtpServer := smtp.NewServer(smtp.BackendFunc(func(conn *smtp.Conn) (smtp.Session, error) {
		return &smtpSession{gateway: g, ip: conn.Conn().(clientConn).ip}, nil
	}))
	smtpServer.Domain = smtpHost
	smtpServer.AllowInsecureAuth = true
	smtpServer.ReadTimeout = time.Minute
	smtpServer.WriteTimeout = time.Minute

	imapConns := &chanListener{conns: make(chan net.Conn), addr: listener.Addr()}
	smtpConns := &chanListener{conns: make(chan net.Conn), addr: listener.Addr()}
	go imapServer.Serve(imapConns)
	go smtpServer.Serve(smtpConns)

	var count atomic.Int64
	config := &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	for {
		raw, err := listener.Accept()
		if err != nil {
			log.Printf("listener: %v", err)
			return
		}
		go func() {
			raw.SetDeadline(time.Now().Add(15 * time.Second))
			ip, err := readClientIP(raw)
			conn := tls.Server(raw, config)
			if err == nil {
				err = conn.Handshake()
			}
			if err != nil {
				raw.Close()
				return
			}
			raw.SetDeadline(time.Time{})
			// A client that sends no server name gets IMAP.
			if strings.EqualFold(conn.ConnectionState().ServerName, smtpHost) {
				log.Printf("smtp from %s", network(ip))
				smtpConns.conns <- clientConn{conn, ip, nil}
			} else {
				label := fmt.Sprintf("imap#%d", count.Add(1))
				log.Printf("%s from %s", label, network(ip))
				imapConns.conns <- clientConn{conn, ip, &trace{label: label, pending: map[string]pendingCommand{}}}
			}
		}()
	}
}

func main() {
	cert, err := tls.X509KeyPair([]byte(env("TLS_CERT")), []byte(env("TLS_KEY")))
	if err != nil {
		log.Fatal(err)
	}
	// The image has no /tmp of its own.
	cacheDir := cmp.Or(os.Getenv("CACHE_DIR"), "/cache")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		log.Fatal(err)
	}
	listener, err := net.Listen("tcp", ":"+cmp.Or(os.Getenv("PORT"), "993"))
	if err != nil {
		log.Fatal(err)
	}
	// The Worker waits for this before it forwards clients, so none arrive while the container boots.
	go func() {
		log.Fatal(http.ListenAndServe(":8080", http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})))
	}()
	// Without this, Go as the container's main process ends with code 2 on SIGTERM, the same code as a crash.
	started := time.Now()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM)
	go func() {
		<-stop
		log.Printf("stopping: SIGTERM after %s", time.Since(started).Round(time.Second))
		os.Exit(0)
	}()
	g := &gateway{jmapURL: env("JMAP_URL"), uidsURL: env("UIDS_URL"), cacheDir: cacheDir, mailboxes: map[string]*mailbox{}, failures: map[string][]time.Time{}}
	g.serve(listener, cert, strings.ToLower(env("SMTP_HOST")))
	os.Exit(1)
}
