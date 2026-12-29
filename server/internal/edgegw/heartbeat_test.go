package edgegw_test

import (
	"context"
	"net"
	"net/http"
	"sync"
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
	conn := s.plain(&websocket.DialOptions{OnPingReceived: func(context.Context, []byte) bool { return false }})
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, hello("m1")))
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	defer cancel()
	_, _, err := conn.Read(ctx) // hello_ok
	require.NoError(t, err)
	_, _, err = conn.Read(ctx)
	require.Error(t, err)
	require.NoError(t, ctx.Err())
	assert.EqualValues(t, -1, websocket.CloseStatus(err))
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "disconnected", "offline"}, s.of("m1"))
	assert.False(t, s.gateway.Online("m1"))
}

func TestHeartbeat_Answered_KeepsAnIdleConnection(t *testing.T) {
	const interval, limit = 10 * time.Millisecond, time.Second
	o := beating(interval, limit)
	// These are over with the handshake and with each write.
	o.HelloTimeout, o.WriteTimeout = limit, limit
	s := newSite(t, o)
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

// onlyMessages is longer than any ping or pong: a network that is held lets these
// pass until a message is on its way. After that they have to wait behind it.
const onlyMessages = 200

// While a long message is on its way to a slow machine, neither a ping nor the
// answer to one gets through. That is no silence of the machine. The library
// would also close the connection if one of them had to wait for five seconds.
func TestHeartbeat_LongMessageToTheMachine_StaysConnected(t *testing.T) {
	const limit, limitOfTheLibrary = time.Second, 5 * time.Second
	s := newSite(t, beating(10*time.Millisecond, limit))
	s.network.Free = onlyMessages
	conn := s.deaf("m1")
	conn.SetReadLimit(-1)
	readAll(conn)
	require.NoError(t, conn.Ping(t.Context()))

	s.network.Lock()
	require.NoError(t, s.gateway.Send("m1", prompt(1<<20)))
	pinged := make(chan error, 1)
	go func() { pinged <- conn.Ping(t.Context()) }()
	time.Sleep(limitOfTheLibrary + limit/2) // the network, not the test, takes this time
	s.network.Unlock()
	require.NoError(t, waitFor(t, "the ping of the machine is answered", pinged))
	require.NoError(t, s.gateway.Send("m1", ack("s", 1)))
	assert.Equal(t, []string{"hello", "connected", "online"}, s.of("m1"))
}

// What arrives during a message counts from the end of the message. The time that
// the message takes is not given to the machine on top of that.
func TestHeartbeat_NoAnswerAfterALongMessage_Disconnects(t *testing.T) {
	const limit, message = time.Second, 2500 * time.Millisecond
	s := newSite(t, beating(10*time.Millisecond, limit))
	s.network.Free = onlyMessages
	conn := s.deaf("m1")

	s.network.Lock()
	unlock := sync.OnceFunc(s.network.Unlock)
	defer unlock() // also if the test fails before
	require.NoError(t, s.gateway.Send("m1", prompt(8<<10)))
	time.Sleep(message) // the network, not the test, takes this time
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, encode(report(1))))
	s.wait("m1", "handle", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "handle"}, s.of("m1"))

	written := time.Now()
	unlock()
	s.wait("m1", "offline", 1)
	assert.Less(t, time.Since(written), message)
	assert.Equal(t, []any{"no sign of life from the machine"}, s.disconnections(1))
}

// What the network takes says nothing about the machine. A dead one must not stay
// online because somebody goes on sending prompts to it.
func TestHeartbeat_NoAnswerWhileMessagesAreSent_Disconnects(t *testing.T) {
	const limit = 500 * time.Millisecond
	s := newSite(t, beating(10*time.Millisecond, limit))
	s.deaf("m1")
	began := time.Now()
	for s.gateway.Send("m1", ack("s", 1)) == nil {
		require.Less(t, time.Since(began), 10*limit, "the machine is still online")
		time.Sleep(limit / 100)
	}
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "disconnected", "offline"}, s.of("m1"))
	assert.Equal(t, []any{"no sign of life from the machine"}, s.disconnections(1))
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
