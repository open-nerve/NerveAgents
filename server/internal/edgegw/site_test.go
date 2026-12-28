package edgegw_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

const (
	timeout = 20 * time.Second // ends a test that would otherwise hang
	never   = time.Hour        // for what a test does not want to happen by itself

	secret = "a-credential-that-nobody-may-see"
)

// quiet has nothing happen by itself.
var quiet = edgegw.Options{
	PingInterval: never, PongTimeout: never, HelloTimeout: never, SeenInterval: never, WriteTimeout: never,
	ServerVersion: "1.2.3",
}

// site is a server with only the gateway. It is the Handler too: it notes every
// callback as "machine: callback", then does what the test wants. For one
// machine they must never overlap.
type site struct {
	t       *testing.T
	gateway *edgegw.Gateway
	url     string
	log     *testutil.Log
	network heldNetwork

	// Set before the first connection, or with set.
	hello        func(ctx context.Context, h *protocol.Hello) (*protocol.HelloRejected, error)
	connected    func(ctx context.Context, id string) error
	handle       func(ctx context.Context, id string, m protocol.EdgeToCenter) error
	disconnected func(id string)
	presence     func(id string)
	seen         func(id string)

	mu       sync.Mutex
	events   []string
	changed  chan struct{}
	inside   map[string]string // the callback of each machine that is running
	messages []protocol.EdgeToCenter
}

func newSite(t *testing.T, options edgegw.Options) *site {
	t.Helper()
	s := &site{t: t, log: testutil.CaptureLog(t), changed: make(chan struct{}), inside: map[string]string{}}
	s.gateway = edgegw.New(s, options)
	server := httptest.NewUnstartedServer(s.gateway)
	server.Listener = heldListener{server.Listener, &s.network}
	server.Start()
	s.url = server.URL
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		assert.NoError(t, s.gateway.Close(ctx))
		server.Close()
		requireNothingRunning(t)
		assert.NotContains(t, s.log.String(), secret)
	})
	return s
}

// heldNetwork is what the server writes to. While a test holds it, it takes
// nothing, like one whose buffers are full.
type heldNetwork struct {
	sync.RWMutex
	free int // writes up to this length pass all the same
}

type heldListener struct {
	net.Listener
	network *heldNetwork
}

func (l heldListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	return heldConn{conn, l.network}, err
}

type heldConn struct {
	net.Conn
	network *heldNetwork
}

func (c heldConn) Write(p []byte) (int, error) {
	if len(p) > c.network.free {
		c.network.RLock()
		defer c.network.RUnlock()
	}
	return c.Conn.Write(p)
}

// requireNothingRunning waits until no goroutine is in the gateway any more.
func requireNothingRunning(t *testing.T) {
	t.Helper()
	var left []string
	assert.Eventually(t, func() bool {
		stacks := make([]byte, 4<<20)
		stacks = stacks[:runtime.Stack(stacks, true)]
		left = nil
		for stack := range strings.SplitSeq(string(stacks), "\n\n") {
			if strings.Contains(stack, "internal/edgegw.") {
				left = append(left, stack)
			}
		}
		return len(left) == 0
	}, timeout, time.Millisecond)
	assert.Empty(t, left)
}

// set changes what a callback does while the gateway is running.
func (s *site) set(change func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	change()
}

func hook[T any](s *site, field *T) T {
	s.mu.Lock()
	defer s.mu.Unlock()
	return *field
}

func (s *site) note(event string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.noteLocked(event)
}

func (s *site) noteLocked(event string) {
	s.events = append(s.events, event)
	close(s.changed)
	s.changed = make(chan struct{})
}

// enter notes that a callback has begun and returns what to do at its end.
func (s *site) enter(id, callback string) (leave func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if other := s.inside[id]; other != "" {
		s.t.Errorf("%s of %s was called during its %s", callback, id, other)
	}
	s.inside[id] = callback
	s.noteLocked(id + ": " + callback)
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.inside[id] = ""
	}
}

func (s *site) Hello(ctx context.Context, h *protocol.Hello) (*protocol.HelloRejected, error) {
	s.note(h.MachineID + ": hello")
	if fn := hook(s, &s.hello); fn != nil {
		return fn(ctx, h)
	}
	return nil, nil
}

func (s *site) Connected(ctx context.Context, id string) error {
	defer s.enter(id, "connected")()
	if fn := hook(s, &s.connected); fn != nil {
		return fn(ctx, id)
	}
	return nil
}

func (s *site) Handle(ctx context.Context, id string, m protocol.EdgeToCenter) error {
	s.set(func() { s.messages = append(s.messages, m) })
	defer s.enter(id, "handle")()
	if fn := hook(s, &s.handle); fn != nil {
		return fn(ctx, id, m)
	}
	return nil
}

func (s *site) Disconnected(id string) {
	defer s.enter(id, "disconnected")()
	if fn := hook(s, &s.disconnected); fn != nil {
		fn(id)
	}
}

func (s *site) PresenceChanged(id string) {
	now := "offline"
	if s.gateway.Online(id) {
		now = "online"
	}
	defer s.enter(id, now)()
	if fn := hook(s, &s.presence); fn != nil {
		fn(id)
	}
}

func (s *site) Seen(id string) {
	defer s.enter(id, "seen")()
	if fn := hook(s, &s.seen); fn != nil {
		fn(id)
	}
}

// of returns what has happened to the machine so far.
func (s *site) of(id string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ofLocked(id)
}

func (s *site) ofLocked(id string) []string {
	var found []string
	for _, event := range s.events {
		if name, ok := strings.CutPrefix(event, id+": "); ok {
			found = append(found, name)
		}
	}
	return found
}

func count(events []string, event string) (n int) {
	for _, e := range events {
		if e == event {
			n++
		}
	}
	return n
}

// wait returns once the callback has begun n times for the machine.
func (s *site) wait(id, callback string, n int) {
	s.t.Helper()
	deadline := time.After(timeout)
	for {
		s.mu.Lock()
		events, changed := s.ofLocked(id), s.changed
		s.mu.Unlock()
		if count(events, callback) >= n {
			return
		}
		select {
		case <-changed:
		case <-deadline:
			s.t.Fatalf("%q has not come %d times for %s: %v", callback, n, id, events)
		}
	}
}

// waitFor returns once done is closed or has a value.
func waitFor[T any](t *testing.T, what string, done <-chan T) (value T) {
	t.Helper()
	select {
	case value = <-done:
	case <-time.After(timeout):
		t.Fatalf("waited in vain: %s", what)
	}
	return value
}

func (s *site) received() []protocol.EdgeToCenter {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.messages)
}

// logged returns the lines of the log with this message.
func (s *site) logged(message string) (lines []map[string]any) {
	s.t.Helper()
	for text := range strings.Lines(s.log.String()) {
		var line map[string]any
		require.NoError(s.t, json.Unmarshal([]byte(text), &line))
		if line["msg"] == message {
			lines = append(lines, line)
		}
	}
	return lines
}

// disconnections waits until n connections of machines have ended, and returns
// why.
func (s *site) disconnections(n int) (reasons []any) {
	s.t.Helper()
	require.Eventually(s.t, func() bool {
		return strings.Count(s.log.String(), disconnection) >= n
	}, timeout, time.Millisecond)
	for _, line := range s.logged(disconnection) {
		reasons = append(reasons, line["reason"])
	}
	return reasons
}

const disconnection = "a machine has disconnected"

// connect has the machine come online.
func (s *site) connect(id string) *testutil.EdgeClient {
	s.t.Helper()
	before := count(s.of(id), "connected")
	c := testutil.DialEdge(s.t, s.url)
	c.Hello(id, secret)
	testutil.Expect[*protocol.HelloOK](c)
	s.wait(id, "connected", before+1)
	require.Eventually(s.t, func() bool { return s.gateway.Online(id) }, timeout, time.Millisecond)
	return c
}

// plain is a client with options of its own, which reads only if the test does.
func (s *site) plain(options *websocket.DialOptions) *websocket.Conn {
	s.t.Helper()
	conn, _, err := websocket.Dial(s.t.Context(), s.url, options)
	require.NoError(s.t, err)
	s.t.Cleanup(func() { _ = conn.CloseNow() })
	return conn
}

// deaf connects a machine that never reads, and so never answers a ping.
func (s *site) deaf(id string) *websocket.Conn {
	s.t.Helper()
	conn := s.plain(nil)
	require.NoError(s.t, conn.Write(s.t.Context(), websocket.MessageText, hello(id)))
	s.wait(id, "online", 1)
	return conn
}

func hello(id string) []byte {
	return encode(&protocol.Hello{
		Type: protocol.HelloTypeHello, ProtocolVersion: protocol.Version, EdgeVersion: "1", MachineID: id, Credential: secret,
	})
}

func encode(m protocol.EdgeToCenter) []byte {
	data, err := protocol.EncodeEdgeToCenter(m)
	if err != nil {
		panic(err)
	}
	return data
}

// report is a message of the edge program that carries a number.
func report(n int) *protocol.SessionInfo {
	title := fmt.Sprint(n)
	return &protocol.SessionInfo{Type: protocol.SessionInfoTypeSessionInfo, SessionID: "s", Title: &title}
}

func numbers(messages []protocol.EdgeToCenter) []string {
	var found []string
	for _, m := range messages {
		found = append(found, *m.(*protocol.SessionInfo).Title)
	}
	return found
}

// padded is a message of exactly that many bytes.
func padded(m []byte, size int) []byte {
	return append(m, strings.Repeat(" ", size-len(m))...)
}

// ack is a message of the server that carries a number.
func ack(session string, n int) *protocol.RecordsAck {
	return &protocol.RecordsAck{Type: protocol.RecordsAckTypeRecordsAck, SessionID: session, AckedSeq: n}
}

// prompt is a message of the server with a text of that length.
func prompt(length int) *protocol.Command {
	params, err := json.Marshal(protocol.PromptParams{
		SessionID: "s", TurnID: "t", Text: strings.Repeat("a", length), Agent: protocol.AgentKindCodex, Cwd: "/",
	})
	if err != nil {
		panic(err)
	}
	return &protocol.Command{Type: "command", CommandID: "c", Kind: protocol.CommandKindPrompt, Params: params}
}

func rejection(reason protocol.HelloRejectedReason) *protocol.HelloRejected {
	r := &protocol.HelloRejected{Type: protocol.HelloRejectedTypeHelloRejected, Reason: reason, Message: "no"}
	if reason == protocol.HelloRejectedReasonProtocolMismatch {
		version := protocol.Version
		r.RequiredProtocolVersion = &version
	}
	return r
}

func status(t *testing.T, url string) int {
	t.Helper()
	_, res, err := websocket.Dial(t.Context(), url, nil)
	require.Error(t, err)
	require.NotNil(t, res, "%v", err)
	return res.StatusCode
}

var _ http.Handler = (*edgegw.Gateway)(nil)
