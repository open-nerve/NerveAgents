package live

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

const timeout = 20 * time.Second // ends a test that would otherwise hang

// What is logged when Redis stops answering, and when it is back.
const (
	stopped = "redis does not answer"
	back    = "redis answers again"
)

// The messages of the library count too, as in the real server.
func init() { redis.SetLogger(&logsafe.RedisLogger{}) }

// eager tries again very soon.
func eager() limits {
	l := defaults()
	l.minPause, l.maxPause = time.Millisecond, 8*time.Millisecond
	return l
}

// line is the way to a Redis, which a test can change and hold up.
type line struct {
	t        *testing.T
	patience time.Duration // how long the library waits for an answer

	mu      sync.Mutex
	options redis.Options // of where it leads now
	conns   []net.Conn
	held    bool   // whatever is sent gets lost on the way, so that nothing is answered
	split   string // when this arrives, the line falls silent just before it for once
	dials   int
	writes  int
}

// newLine returns a line to the Redis at url. When the test ends, nothing may be left
// of the relays that use it.
func newLine(t *testing.T, url string) *line {
	t.Helper()
	t.Cleanup(func() { testutil.NothingRunning(t, "internal/live.(*Relay).") })
	l := &line{t: t, patience: time.Second}
	l.lead(url)
	return l
}

func (l *line) lead(url string) {
	l.t.Helper()
	options, err := redis.ParseURL(url)
	require.NoError(l.t, err)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.options = *options
}

func (l *line) hold(held bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.held = held
}

// cut breaks all connections.
func (l *line) cut() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, conn := range l.conns {
		_ = conn.Close()
	}
}

// splitBefore has the next message that contains text arrive in two parts, the second
// one beginning with text, with a long silence in between.
func (l *line) splitBefore(text string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.split = text
}

func (l *line) hasSplit() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.split == ""
}

func (l *line) written() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.writes
}

func (l *line) dialed() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.dials
}

func (l *line) dial(ctx context.Context, network, _ string) (net.Conn, error) {
	l.mu.Lock()
	l.dials++
	address := l.options.Addr
	l.mu.Unlock()
	conn, err := new(net.Dialer).DialContext(ctx, network, address)
	if err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.conns = append(l.conns, conn)
	return &heldConn{Conn: conn, line: l}, nil
}

type heldConn struct {
	net.Conn
	line   *line
	silent bool   // the next Read waits for longer than it may
	rest   []byte // that comes after that
}

func (c *heldConn) Read(p []byte) (int, error) {
	if c.silent {
		c.silent = false
		return 0, os.ErrDeadlineExceeded
	}
	if len(c.rest) > 0 {
		n := copy(p, c.rest)
		c.rest = c.rest[n:]
		return n, nil
	}
	n, err := c.Conn.Read(p)
	c.line.mu.Lock()
	defer c.line.mu.Unlock()
	if c.line.split != "" {
		if first, _, found := bytes.Cut(p[:n], []byte(c.line.split)); found {
			c.line.split, c.silent = "", true
			c.rest = bytes.Clone(p[len(first):n])
			return len(first), nil
		}
	}
	return n, err
}

func (c *heldConn) Write(p []byte) (int, error) {
	c.line.mu.Lock()
	c.line.writes++
	held := c.line.held
	c.line.mu.Unlock()
	if held {
		return len(p), nil
	}
	return c.Conn.Write(p)
}

func (l *line) client() *redis.Client {
	client := redis.NewClient(&redis.Options{Dialer: l.dial, ContextTimeoutEnabled: true, ReadTimeout: l.patience})
	l.t.Cleanup(func() { assert.NoError(l.t, client.Close()) })
	return client
}

// receiver is a Relay with what it has delivered.
type receiver struct {
	*Relay
	t         *testing.T
	delivered chan *protocol.LivePush
}

// relay starts a Relay, which ends with the test.
func (l *line) relay(limits limits) *receiver {
	l.t.Helper()
	r := &receiver{t: l.t, delivered: make(chan *protocol.LivePush, 1000)}
	r.Relay = start(l.client(), func(m *protocol.LivePush) { r.delivered <- m }, limits)
	l.t.Cleanup(func() { assert.NoError(l.t, r.Close()) })
	return r
}

const probe = "probe" // the session of the messages of works

// works returns once what is published now arrives. By then nothing is on its way.
func (r *receiver) works() {
	r.t.Helper()
	for deadline := time.After(timeout); ; {
		latest := ids.New()
		r.Publish(&protocol.LivePush{Type: "live", SessionID: probe, TurnID: latest, Event: delta("", "").Event})
		for waits := true; waits; {
			select {
			case m := <-r.delivered:
				if m.TurnID == latest {
					return
				}
				require.Equal(r.t, probe, m.SessionID)
			case <-time.After(10 * time.Millisecond): // it was dropped
				waits = false
			case <-deadline:
				r.t.Fatal("nothing is passed on")
			}
		}
	}
}

// receive returns the next n messages that are not from works.
func (r *receiver) receive(n int) (got []*protocol.LivePush) {
	r.t.Helper()
	for len(got) < n {
		if m := testutil.Receive(r.t, "live content", r.delivered); m.SessionID != probe {
			got = append(got, m)
		}
	}
	return got
}

func delta(sessionID, text string) *protocol.LivePush {
	event, err := protocol.Marshal(protocol.MessageDeltaEvent{Kind: "message_delta", MessageID: "m", Text: text})
	if err != nil {
		panic(err)
	}
	return &protocol.LivePush{Type: protocol.LivePushTypeLive, SessionID: sessionID, TurnID: "t", Event: event}
}

// logged returns the messages in the log.
func logged(t *testing.T, log *testutil.Log) (found []string) {
	t.Helper()
	for text := range strings.Lines(log.String()) {
		var line struct{ Msg string }
		require.NoError(t, json.Unmarshal([]byte(text), &line))
		found = append(found, line.Msg)
	}
	return found
}

// waitForLog returns once the log has exactly these messages.
func waitForLog(t *testing.T, log *testutil.Log, expected ...string) {
	t.Helper()
	require.EventuallyWithT(t, func(c *assert.CollectT) { assert.Equal(c, expected, logged(t, log)) }, timeout, time.Millisecond)
}

func TestRelay_RedisIsNotThere_ItTriesAgainAfterGrowingPauses(t *testing.T) {
	log := testutil.CaptureLog(t)
	limits := defaults()
	pauses, next := make(chan time.Duration), make(chan time.Time)
	limits.after = func(d time.Duration) <-chan time.Time { pauses <- d; return next }
	l := newLine(t, "redis://127.0.0.1:1")
	l.relay(limits)
	for _, expected := range []time.Duration{100, 200, 400, 800, 1600, 3200, 6400, 10_000, 10_000} {
		before := l.dialed()
		assert.Equal(t, expected*time.Millisecond, testutil.Receive(t, "a pause", pauses))
		next <- time.Now()
		require.Eventually(t, func() bool { return l.dialed() > before }, timeout, time.Millisecond)
	}
	testutil.Receive(t, "a pause", pauses)
	assert.Equal(t, []string{stopped}, logged(t, log))
	assert.Contains(t, log.String(), "connection refused")
}

func TestRelay_RedisIsNotThere_WhatIsPublishedIsDropped(t *testing.T) {
	testutil.CaptureLog(t)
	r := newLine(t, "redis://127.0.0.1:1").relay(eager())
	for range 1000 {
		r.Publish(delta("s", "text"))
	}
	assert.Empty(t, r.queue)
	require.NoError(t, r.Close())
	r.Publish(delta("s", "text")) // nobody is there any more, which does no harm
	assert.Empty(t, r.queue)
	require.NoError(t, r.Close(), "for the second time")
}
