// IMAP and SMTP gateway for Mailflare: serves one Mailflare mailbox per login to ordinary mail apps by
// translating to JMAP. Mail stays in Mailflare; the gateway keeps only IMAP message numbers and a cache.
package main

import (
	"cmp"
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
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
	jmapURL, uidDir, cacheDir string

	mu        sync.Mutex
	mailboxes map[string]*mailbox
	// shortcut: failures and sent are forgotten on restart; store them if app passwords ever become guessable.
	failures map[string][]time.Time
	sent     map[string]sentMail
}

func newGateway(jmapURL, uidDir, cacheDir string) *gateway {
	return &gateway{jmapURL: jmapURL, uidDir: uidDir, cacheDir: cacheDir,
		mailboxes: map[string]*mailbox{}, failures: map[string][]time.Time{}, sent: map[string]sentMail{}}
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
func (g *gateway) login(protocol, ip, username, password string) (*client, *mailbox, error) {
	username = strings.ToLower(strings.TrimSpace(username))
	if g.blocked(ip, username) {
		log.Printf("%s login from %s: blocked after too many failures", protocol, network(ip))
		return nil, nil, errAuth
	}
	c, m, err := g.check(username, password)
	if err == nil {
		err = m.refresh(c)
	}
	switch {
	case errors.Is(err, errAuth):
		g.recordFailure(ip, username)
		log.Printf("%s login from %s: refused", protocol, network(ip))
	case err != nil:
		log.Printf("%s login from %s: %v", protocol, network(ip), err)
	default:
		log.Printf("%s login from %s: ok", protocol, network(ip))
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
			g.mailboxes[id] = &mailbox{accountID: c.accountID, id: item.ID, uidDir: g.uidDir, cacheDir: g.cacheDir,
				checked: map[string]time.Time{}, deleted: map[string]bool{}}
		}
		return c, g.mailboxes[id], nil
	}
	return nil, nil, errAuth
}

func clientIP(addr net.Addr) string {
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String()
	}
	return host
}

// network shortens an address to what tells a phone from a mail provider's servers.
func network(ip string) string {
	if parts := strings.SplitN(ip, ".", 3); len(parts) == 3 {
		return parts[0] + "." + parts[1] + ".*"
	}
	return strings.Join(strings.SplitN(ip, ":", 4)[:min(3, strings.Count(ip, ":"))], ":") + ":*"
}

// certificate follows the files on disk, so a renewed certificate is used without a restart.
type certificate struct {
	certFile, keyFile string

	mu       sync.Mutex
	modified time.Time
	current  *tls.Certificate
}

func (c *certificate) get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	info, err := os.Stat(c.certFile)
	if err == nil && !info.ModTime().Equal(c.modified) {
		var pair tls.Certificate
		if pair, err = tls.LoadX509KeyPair(c.certFile, c.keyFile); err == nil {
			c.current, c.modified = &pair, info.ModTime()
		}
	}
	if err != nil && c.current != nil {
		log.Printf("certificate: %v; still using the previous one", err)
		err = nil
	}
	return c.current, err
}

// imapListener opens TLS and traces the commands of each connection.
type imapListener struct {
	net.Listener
	config *tls.Config
	count  atomic.Int64
}

type tracedConn struct {
	*tls.Conn
	trace *trace
}

func (l *imapListener) Accept() (net.Conn, error) {
	raw, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	// Drops clients that never finish the TLS handshake. The IMAP library sets its own deadlines afterwards.
	raw.SetReadDeadline(time.Now().Add(30 * time.Second))
	t := &trace{label: fmt.Sprintf("imap#%d", l.count.Add(1)), pending: map[string]pendingCommand{}}
	log.Printf("%s from %s", t.label, network(clientIP(raw.RemoteAddr())))
	return tracedConn{tls.Server(raw, l.config), t}, nil
}

func (c tracedConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.trace.received(p[:n])
	return n, err
}

func (c tracedConn) Write(p []byte) (int, error) {
	c.trace.sent(p)
	return c.Conn.Write(p)
}

func (c tracedConn) Close() error {
	c.trace.closed()
	return c.Conn.Close()
}

// serve runs IMAP and SMTP over TLS, and SMTP that starts TLS itself (port 587), until one of them fails.
func (g *gateway) serve(imaps, smtps, submission net.Listener, config *tls.Config, hostname string) error {
	imapServer := imapserver.New(&imapserver.Options{
		Caps: imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapNamespace: {}, imap.CapSpecialUse: {}, imap.CapMove: {}},
		// The connection is TLS already, but wrapped, so the library cannot see that.
		InsecureAuth: true,
		NewSession: func(conn *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return &session{gateway: g, conn: conn, ip: clientIP(conn.NetConn().RemoteAddr())}, nil, nil
		},
	})
	smtpServer := smtp.NewServer(smtp.BackendFunc(func(conn *smtp.Conn) (smtp.Session, error) {
		return &smtpSession{gateway: g, ip: clientIP(conn.Conn().RemoteAddr())}, nil
	}))
	smtpServer.Domain = hostname
	smtpServer.TLSConfig = config
	smtpServer.MaxMessageBytes = maxUploadBytes - 16<<10 // leaves room for the Bcc line the gateway adds
	smtpServer.MaxRecipients = maxRecipients
	smtpServer.ReadTimeout = 2 * time.Minute
	smtpServer.WriteTimeout = time.Minute

	failed := make(chan error, 3)
	go func() { failed <- imapServer.Serve(&imapListener{Listener: imaps, config: config}) }()
	go func() { failed <- smtpServer.Serve(tls.NewListener(smtps, config)) }()
	go func() { failed <- smtpServer.Serve(submission) }()
	return <-failed
}

func main() {
	dataDir, cacheDir := cmp.Or(os.Getenv("DATA_DIR"), "/data"), cmp.Or(os.Getenv("CACHE_DIR"), "/cache")
	uidDir := filepath.Join(dataDir, "uids")
	for _, dir := range []string{uidDir, cacheDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			log.Fatal(err)
		}
	}
	certs := &certificate{certFile: env("TLS_CERT_FILE"), keyFile: env("TLS_KEY_FILE")}
	if _, err := certs.get(nil); err != nil {
		log.Fatal(err)
	}
	var listeners []net.Listener
	for _, port := range []string{"993", "465", "587"} {
		listener, err := net.Listen("tcp", ":"+port)
		if err != nil {
			log.Fatal(err)
		}
		listeners = append(listeners, listener)
	}
	// Traefik needs a web backend for this host name to keep its certificate renewed.
	go func() {
		log.Fatal(http.ListenAndServe(":8080", http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})))
	}()
	g := newGateway(env("MAILFLARE_URL"), uidDir, cacheDir)
	config := &tls.Config{GetCertificate: certs.get, MinVersion: tls.VersionTLS12}
	log.Print("ready")
	log.Fatal(g.serve(listeners[0], listeners[1], listeners[2], config, env("HOSTNAME_PUBLIC")))
}
