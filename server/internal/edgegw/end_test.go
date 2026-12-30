package edgegw_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestDisconnect_ClosesTheConnection(t *testing.T) {
	s := newSite(t, quiet)
	c := s.connect("m1")
	other := s.connect("m2")
	s.gateway.Disconnect("unknown")
	s.gateway.Disconnect("m1")
	s.gateway.Disconnect("m1")
	c.ExpectClosed()
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "disconnected", "offline"}, s.of("m1"))
	assert.True(t, s.gateway.Online("m2"))
	assert.False(t, other.Closed())
}

func TestDisconnectAll_ClosesTheConnections_AndTakesNewOnes(t *testing.T) {
	s := newSite(t, quiet)
	s.gateway.DisconnectAll()
	first, second := s.connect("m1"), s.connect("m2")
	s.gateway.DisconnectAll()
	first.ExpectClosed()
	second.ExpectClosed()
	s.wait("m1", "offline", 1)
	s.wait("m2", "offline", 1)
	s.connect("m1")
	assert.True(t, s.gateway.Online("m1"))
}

// The machine can give a reason, which is a text like any other.
func TestLog_SaysWhyAConnectionHasEnded_WithoutTheWordsOfTheMachine(t *testing.T) {
	const content = "what-the-machine-says"
	s := newSite(t, quiet)
	conn := s.deaf("m1")
	go func() { _ = conn.Close(websocket.StatusGoingAway, content) }()
	assert.Equal(t, []any{"closed by the machine with status 1001"}, s.disconnections(1))
	assert.NotContains(t, s.log.String(), content)

	s.connect("m1")
	s.connect("m1")
	assert.Equal(t, "replaced by a new connection of the machine", s.disconnections(2)[1])
	s.gateway.Disconnect("m1")
	assert.Equal(t, "disconnected by the server", s.disconnections(3)[2])
}

// The status is only for a machine that has been replaced: with it, it stays away for
// minutes.
func TestStatus_AnyOtherEnd_HasNone(t *testing.T) {
	for name, end := range map[string]func(s *site, c *testutil.EdgeClient){
		"the machine is disconnected": func(s *site, _ *testutil.EdgeClient) { s.gateway.Disconnect("m1") },
		"all are disconnected":        func(s *site, _ *testutil.EdgeClient) { s.gateway.DisconnectAll() },
		"the server stops":            func(s *site, _ *testutil.EdgeClient) { s.gateway.End() },
		"a message cannot be handled": func(s *site, c *testutil.EdgeClient) {
			s.set(func() {
				s.handle = func(context.Context, string, protocol.EdgeToCenter) error { return errors.New("broken") }
			})
			c.Send(report(1))
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, quiet)
			c := s.connect("m1")
			end(s, c)
			assert.EqualValues(t, -1, c.ExpectClosed())
		})
	}
}

// The callbacks use the gateway, also for the machine that they are about.
func TestCallbacks_UseTheGateway_WithoutWaitingForThemselves(t *testing.T) {
	s := newSite(t, quiet)
	use := func(id string) {
		s.gateway.Online(id)
		_ = s.gateway.Send(id, ack("s", 1))
		s.gateway.Disconnect("other")
	}
	s.hello = func(_ context.Context, h *protocol.Hello) (*protocol.HelloRejected, error) {
		use(h.MachineID)
		s.gateway.Disconnect(h.MachineID)
		return nil, nil
	}
	s.connected = func(_ context.Context, id string) error { use(id); return nil }
	s.presence = use
	s.handle = func(_ context.Context, id string, _ protocol.EdgeToCenter) error {
		use(id)
		s.gateway.Disconnect(id)
		return nil
	}
	s.disconnected = func(id string) { use(id); s.gateway.Disconnect(id) }
	c := s.connect("m1")
	c.Send(report(1))
	c.Send(report(2))
	c.ExpectClosed()
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "handle", "disconnected", "offline"}, s.of("m1"))
}

func TestDisconnect_FromHandle_NoMoreMessagesAreHandled(t *testing.T) {
	s := newSite(t, quiet)
	for round := range 20 {
		id := fmt.Sprint("m", round)
		s.set(func() {
			s.handle = func(context.Context, string, protocol.EdgeToCenter) error {
				// The message after the one that is ignored will be waiting.
				assert.Eventually(t, func() bool { return len(s.ignored()) > round }, timeout, time.Millisecond)
				s.gateway.Disconnect(id)
				return nil
			}
		})
		c := s.connect(id)
		c.Send(report(1))
		c.SendRaw([]byte(`{"type":"session_info"}`))
		c.Send(report(2))
		s.wait(id, "offline", 1)
		assert.Equal(t, []string{"hello", "connected", "online", "handle", "disconnected", "offline"}, s.of(id))
	}
}

func TestDisconnect_FromConnected_TheMachineNeverComesOnline(t *testing.T) {
	s := newSite(t, quiet)
	s.connected = func(_ context.Context, id string) error { s.gateway.Disconnect(id); return nil }
	c := testutil.DialEdge(t, s.url)
	c.Hello("m1", secret)
	c.ExpectClosed()
	s.wait("m1", "disconnected", 1)
	s.set(func() { s.connected = nil })
	s.connect("m1")
	assert.Equal(t, []string{"hello", "connected", "disconnected", "hello", "connected", "online"}, s.of("m1"))
}

func TestDisconnect_FromSeen(t *testing.T) {
	o := quiet
	o.SeenInterval = time.Millisecond
	s := newSite(t, o)
	s.seen = s.gateway.Disconnect // the machine is not in the database any more
	c := testutil.DialEdge(t, s.url)
	c.Hello("m1", secret)
	c.ExpectClosed()
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "seen", "disconnected", "offline"}, s.of("m1"))
}

func closing(t *testing.T, limit time.Duration) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), limit)
	t.Cleanup(cancel)
	return ctx
}

func TestClose_EndsAllConnectionsAndRefusesNewOnes(t *testing.T) {
	s := newSite(t, quiet)
	s.handle = func(ctx context.Context, _ string, _ protocol.EdgeToCenter) error { <-ctx.Done(); return ctx.Err() }
	idle, busy, unknown := s.connect("m1"), s.connect("m2"), testutil.DialEdge(t, s.url)
	busy.Send(report(1))
	s.wait("m2", "handle", 1)

	require.NoError(t, s.gateway.Close(closing(t, timeout)))
	// All of it has happened by now.
	assert.Equal(t, []string{"hello", "connected", "online", "disconnected", "offline"}, s.of("m1"))
	assert.Equal(t, []string{"hello", "connected", "online", "handle", "disconnected", "offline"}, s.of("m2"))
	testutil.NothingRunning(t, "internal/edgegw.")
	for _, c := range []*testutil.EdgeClient{idle, busy, unknown} {
		c.ExpectClosed()
	}
	assert.Equal(t, http.StatusServiceUnavailable, status(t, s.url))
	assert.NoError(t, s.gateway.Close(closing(t, timeout)), "again")
}

func TestClose_NoConnections_ReturnsAtOnce(t *testing.T) {
	s := newSite(t, quiet)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	assert.NoError(t, s.gateway.Close(ctx))
	assert.Equal(t, http.StatusServiceUnavailable, status(t, s.url))
}

func TestClose_CallbackThatIgnoresItsContext_ReturnsAtTheDeadline(t *testing.T) {
	for _, stuck := range []string{"hello", "connected", "handle", "disconnected"} {
		t.Run(stuck, func(t *testing.T) {
			s := newSite(t, quiet)
			held, proceed := make(chan struct{}), make(chan struct{})
			hold := func() { close(held); <-proceed }
			switch stuck {
			case "hello":
				s.hello = func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) { hold(); return nil, nil }
			case "connected":
				s.connected = func(context.Context, string) error { hold(); return nil }
			case "handle":
				s.handle = func(context.Context, string, protocol.EdgeToCenter) error { hold(); return nil }
			case "disconnected":
				s.disconnected = func(string) { hold() }
			}
			c := testutil.DialEdge(t, s.url)
			c.Hello("m1", secret)
			c.Send(report(1))
			c.Send(report(2))
			if stuck == "disconnected" {
				s.wait("m1", "handle", 2)
				s.gateway.Disconnect("m1")
			}
			waitFor(t, "the callback is called", held)

			assert.ErrorIs(t, s.gateway.Close(closing(t, 20*time.Millisecond)), context.DeadlineExceeded)
			c.ExpectClosed()
			before := s.of("m1")
			close(proceed)
			testutil.NothingRunning(t, "internal/edgegw.")
			assert.Equal(t, before, s.of("m1"), "no callback begins after Close has returned")
			assert.NoError(t, s.gateway.Close(closing(t, timeout)), "nothing is left")
		})
	}
}

// A rejected machine that does not close its side is waited for, but not when
// the server stops.
func TestClose_WhileARejectedMachineIsWaitedFor_DoesNotWait(t *testing.T) {
	s := newSite(t, quiet)
	s.hello = func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) {
		return rejection(protocol.HelloRejectedReasonCredentialInvalid), nil
	}
	conn := s.plain(nil)
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, hello("m1")))
	_, _, err := conn.Read(t.Context()) // the answer; what follows it is not read
	require.NoError(t, err)
	start := time.Now()
	require.NoError(t, s.gateway.Close(closing(t, timeout)))
	assert.Less(t, time.Since(start), 4*time.Second) // the library would wait for 5 seconds
}

func TestClose_WhileAConnectionWaitsForItsTurn(t *testing.T) {
	s := newSite(t, quiet)
	c, release := s.holdOld("m1")
	closed := make(chan error, 1)
	go func() { closed <- s.gateway.Close(closing(t, timeout)) }()
	c.ExpectClosed()
	release()
	assert.NoError(t, waitFor(t, "Close returns", closed))
	assert.Equal(t, []string{"hello", "connected", "online", "hello", "disconnected", "offline"}, s.of("m1"))
}
