package edgegw_test

import (
	"context"
	"net"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func beating(ping, pong time.Duration) edgegw.Options {
	o := quiet
	o.PingInterval, o.PongTimeout = ping, pong
	return o
}

// readAll reads until the connection ends. It answers pings, as any reading does.
func readAll(conn *websocket.Conn) (ended <-chan struct{}) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if _, _, err := conn.Read(context.Background()); err != nil {
				return
			}
		}
	}()
	return done
}

func TestHeartbeat_NoAnswer_DisconnectsOnce(t *testing.T) {
	s := newSite(t, beating(10*time.Millisecond, 500*time.Millisecond))
	s.deaf("m1")
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "disconnected", "offline"}, s.of("m1"))
	assert.False(t, s.gateway.Online("m1"))
}

func TestHeartbeat_Answered_KeepsAnIdleConnection(t *testing.T) {
	const interval, limit = 10 * time.Millisecond, time.Second
	s := newSite(t, beating(interval, limit))
	var pings atomic.Int64
	conn := s.plain(&websocket.DialOptions{OnPingReceived: func(context.Context, []byte) bool {
		pings.Add(1)
		return true
	}})
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, hello("m1")))
	readAll(conn)
	// Each ping takes at least the interval, so this is twice the limit.
	require.Eventually(t, func() bool { return pings.Load() >= int64(2*limit/interval) }, timeout, interval)
	assert.Equal(t, []string{"hello", "connected", "online"}, s.of("m1"))
}

// A client cannot answer pings while it sends one large frame, and on a slow
// line that takes longer than the limit. If that were taken for silence, the
// machine would never get its message through.
func TestHeartbeat_OneMessageTakesLongerThanTheLimit_StaysConnected(t *testing.T) {
	const limit = time.Second
	s := newSite(t, beating(10*time.Millisecond, limit))
	line := &slowLine{}
	conn := s.plain(&websocket.DialOptions{HTTPClient: line.client()})
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, hello("m1")))
	s.wait("m1", "online", 1)

	line.slowUntil.Store(time.Now().Add(2 * limit).UnixNano())
	start := time.Now()
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, padded(encode(report(1)), 1<<20)))
	require.Greater(t, time.Since(start), 2*limit)
	s.wait("m1", "handle", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "handle"}, s.of("m1"))
}

// slowLine is a network on which nothing but a few bytes at a time gets through,
// until the time that slowUntil says.
type slowLine struct{ slowUntil atomic.Int64 }

func (l *slowLine) client() *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			conn, err := (&net.Dialer{}).DialContext(ctx, network, address)
			return slowConn{conn, l}, err
		},
	}}
}

type slowConn struct {
	net.Conn
	line *slowLine
}

func (c slowConn) Write(p []byte) (written int, err error) {
	for time.Now().UnixNano() < c.line.slowUntil.Load() && written < len(p) {
		n, err := c.Conn.Write(p[written:min(written+16, len(p))])
		written += n
		if err != nil {
			return written, err
		}
		time.Sleep(5 * time.Millisecond) // the line, not the test, takes this time
	}
	n, err := c.Conn.Write(p[written:])
	return written + n, err
}

// While a long message is on its way to a slow machine, the network takes nothing
// more. The library would close the connection if that kept a ping, or the answer
// to one, waiting for five seconds.
func TestHeartbeat_PingsCannotBeWrittenForAWhile_StaysConnected(t *testing.T) {
	s := newSite(t, beating(10*time.Millisecond, never))
	conn := s.deaf("m1")
	readAll(conn)
	require.NoError(t, conn.Ping(t.Context()))

	// How long the network takes nothing: longer than that for a ping of the
	// server, which comes first, and then for the answer to one of the machine.
	const limitOfTheLibrary, more = 5 * time.Second, 300 * time.Millisecond
	s.network.Lock()
	time.Sleep(more)
	pinged := make(chan error, 1)
	go func() { pinged <- conn.Ping(t.Context()) }()
	time.Sleep(limitOfTheLibrary + more)
	s.network.Unlock()
	require.NoError(t, waitFor(t, "the ping of the machine is answered", pinged))
	require.NoError(t, s.gateway.Send("m1", ack("s", 1)))
	assert.Equal(t, []string{"hello", "connected", "online"}, s.of("m1"))
}

func TestHeartbeat_PingOfTheMachine_IsAnswered(t *testing.T) {
	s := newSite(t, quiet)
	conn := s.deaf("m1")
	readAll(conn)
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	defer cancel()
	for range 3 {
		require.NoError(t, conn.Ping(ctx))
	}
}

// Messages wait in a buffer while others are handled. That nothing new arrives
// then is not the fault of the machine.
func TestHeartbeat_ManyMessagesThatTakeTheirTime_StaysConnected(t *testing.T) {
	const messages, limit = 40, time.Second
	s := newSite(t, beating(10*time.Millisecond, limit))
	s.handle = func(context.Context, string, protocol.EdgeToCenter) error {
		time.Sleep(2 * limit / messages) // stands for the work, which takes twice the limit
		return nil
	}
	conn := s.deaf("m1")
	readAll(conn)
	for n := range messages {
		require.NoError(t, conn.Write(t.Context(), websocket.MessageText, encode(report(n))))
	}
	s.wait("m1", "handle", messages)
	assert.Zero(t, count(s.of("m1"), "disconnected"))
}

func TestHeartbeat_HandleThatIsStuck_IsStoppedOnceTheMachineIsSilent(t *testing.T) {
	s := newSite(t, beating(10*time.Millisecond, 500*time.Millisecond))
	s.handle = func(ctx context.Context, _ string, _ protocol.EdgeToCenter) error {
		waitFor(t, "the context of Handle ends", ctx.Done())
		return ctx.Err()
	}
	conn := s.deaf("m1")
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, encode(report(1))))
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "handle", "disconnected", "offline"}, s.of("m1"))
}

func TestSeen_IsCalledWhileTheMachineIsOnline(t *testing.T) {
	o := quiet
	o.SeenInterval = 5 * time.Millisecond
	s := newSite(t, o)
	proceed := make(chan struct{})
	s.connected = func(context.Context, string) error { <-proceed; return nil }
	conn := s.plain(nil)
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, hello("m1")))
	s.wait("m1", "connected", 1)
	close(proceed)
	s.wait("m1", "seen", 3)
	// Not only when nothing else is going on.
	for n := range 100 {
		require.NoError(t, conn.Write(t.Context(), websocket.MessageText, encode(report(n))))
	}
	s.wait("m1", "handle", 100)

	s.gateway.Disconnect("m1")
	s.wait("m1", "offline", 1)
	events := s.of("m1")
	assert.Equal(t, []string{"hello", "connected", "online"}, events[:3])
	assert.Equal(t, []string{"disconnected", "offline"}, events[len(events)-2:])
}
