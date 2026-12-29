package edgegw_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// An edge program has restarted, and its old connection is still there. The old
// one must not make the machine look offline when it goes.
func TestReplace_TheNewConnectionTakesOver_AndTheMachineStaysOnline(t *testing.T) {
	s := newSite(t, quiet)
	old := s.connect("m1")
	stillOnline := func(string) { assert.True(t, s.gateway.Online("m1")) }
	s.set(func() {
		s.disconnected = stillOnline
		s.connected = func(_ context.Context, id string) error { stillOnline(id); return nil }
	})
	c := s.connect("m1")
	assert.Equal(t, edgegw.StatusReplaced, old.ExpectClosed())
	c.Send(report(1))
	s.wait("m1", "handle", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "hello", "disconnected", "connected", "handle"}, s.of("m1"))

	require.NoError(t, s.gateway.Send("m1", ack("s", 1)))
	testutil.Expect[*protocol.RecordsAck](c)
}

// Two programs with one credential would replace each other without end if the old one
// did not get to know. While it is sending, closing its connection at once would reset
// it, and many clients then drop what they have not read yet.
func TestReplace_TheOldOneIsSending_IsReadUntilItKnows(t *testing.T) {
	s := newSite(t, quiet)
	for round := range 10 {
		id := fmt.Sprint("m", round)
		old := s.deaf(id)
		sent, read := make(chan error, 1), make(chan error, 1)
		go func() {
			var err error
			for err == nil {
				err = old.Write(context.Background(), websocket.MessageText, padded(encode(report(1)), 64<<10))
			}
			sent <- err
		}()
		go func() {
			var err error
			for err == nil {
				_, _, err = old.Read(context.Background())
			}
			read <- err
		}()
		s.wait(id, "handle", 1)
		s.connect(id)
		assert.Equal(t, edgegw.StatusReplaced, websocket.CloseStatus(waitFor(t, "the old one is closed", read)))
		err := waitFor(t, "the old one stops sending", sent)
		assert.False(t, errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE), "%v", err)
	}
}

// A machine that has come back from a dead network has an old connection that takes
// nothing any more. The new one does not wait for it.
func TestReplace_TheOldOneIsStuckInAMessage_TheNewOneBeginsAtOnce(t *testing.T) {
	s := newSite(t, quiet)
	s.network.Free = onlyMessages
	old := s.connect("m1")
	s.network.Lock()
	defer s.network.Unlock()
	require.NoError(t, s.gateway.Send("m1", prompt(1<<20)))
	testutil.WaitRunning(t, "internal/edgegw.(*conn).writeText", "internal/testutil.heldConn.Write")

	c := testutil.DialEdge(t, s.url)
	start := time.Now()
	c.Hello("m1", secret)
	s.wait("m1", "connected", 2)
	assert.Less(t, time.Since(start), time.Second)
	// It is cut, and not told in the middle of the message.
	assert.EqualValues(t, -1, old.ExpectClosed())
}

func TestReplace_WhileTheOldOneIsHandling_WaitsForIt(t *testing.T) {
	s := newSite(t, quiet)
	stopped, proceed := make(chan struct{}), make(chan struct{})
	s.handle = func(ctx context.Context, _ string, _ protocol.EdgeToCenter) error {
		waitFor(t, "the context of the old connection ends", ctx.Done())
		close(stopped)
		<-proceed
		return nil
	}
	old := s.connect("m1")
	old.Send(report(1))
	s.wait("m1", "handle", 1)

	c := testutil.DialEdge(t, s.url)
	c.Hello("m1", secret)
	waitFor(t, "the old connection is stopped", stopped)
	old.ExpectClosed()
	testutil.Expect[*protocol.HelloOK](c) // the machine does not have to wait for that
	assert.True(t, s.gateway.Online("m1"))
	assert.Equal(t, []string{"hello", "connected", "online", "handle", "hello"}, s.of("m1"))
	close(proceed)

	s.wait("m1", "connected", 2)
	assert.Equal(t, []string{"hello", "connected", "online", "handle", "hello", "disconnected", "connected"}, s.of("m1"))
	assert.True(t, s.gateway.Online("m1"))
}

func TestReplace_WhileTheOldOneIsConnecting_StopsIt(t *testing.T) {
	s := newSite(t, quiet)
	var calls atomic.Int64
	s.connected = func(ctx context.Context, _ string) error {
		if calls.Add(1) == 1 {
			waitFor(t, "the context of the old connection ends", ctx.Done())
		}
		return nil
	}
	old := testutil.DialEdge(t, s.url)
	old.Hello("m1", secret)
	s.wait("m1", "connected", 1)
	s.connect("m1")
	old.ExpectClosed()
	s.wait("m1", "online", 1)
	assert.Equal(t, []string{"hello", "connected", "hello", "disconnected", "connected", "online"}, s.of("m1"))
}

func TestReplace_ConnectedOfTheNewOneFails_TheMachineIsOffline(t *testing.T) {
	s := newSite(t, quiet)
	s.connect("m1")
	s.set(func() { s.connected = func(context.Context, string) error { return errors.New("broken") } })
	c := testutil.DialEdge(t, s.url)
	c.Hello("m1", secret)
	c.ExpectClosed()
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{
		"hello", "connected", "online", "hello", "disconnected", "connected", "disconnected", "offline",
	}, s.of("m1"))
	assert.False(t, s.gateway.Online("m1"))
}

// holdOld connects the machine twice. The old connection is just being closed,
// and the new one, c, waits for that until release is called.
func (s *site) holdOld(id string) (c *testutil.EdgeClient, release func()) {
	s.t.Helper()
	proceed := make(chan struct{})
	s.set(func() { s.disconnected = func(string) { <-proceed } })
	s.connect(id)
	c = testutil.DialEdge(s.t, s.url)
	c.Hello(id, secret)
	testutil.Expect[*protocol.HelloOK](c)
	s.wait(id, "disconnected", 1)
	return c, func() {
		s.set(func() { s.disconnected = nil })
		close(proceed)
	}
}

// The new connection ends while it still waits for the old one, which has kept
// the machine online for it.
func TestReplace_TheNewOneEndsBeforeItsTurn_TheMachineIsOffline(t *testing.T) {
	for name, end := range map[string]func(s *site, c *testutil.EdgeClient){
		"it goes away": func(s *site, c *testutil.EdgeClient) {
			c.Close()
			s.disconnections(1) // the old one is not that far yet
		},
		"the machine is cut off": func(s *site, c *testutil.EdgeClient) {
			s.gateway.Disconnect("m1")
			c.ExpectClosed()
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, quiet)
			c, release := s.holdOld("m1")
			end(s, c)
			assert.True(t, s.gateway.Online("m1"))
			assert.ErrorIs(t, s.gateway.Send("m1", ack("s", 1)), edgegw.ErrOffline)
			release()
			s.wait("m1", "offline", 1)
			assert.Equal(t, []string{"hello", "connected", "online", "hello", "disconnected", "offline"}, s.of("m1"))
			s.connect("m1") // the machine is not blocked
		})
	}
}

func TestReplace_SeveralWait_OnlyTheLastGetsItsTurn(t *testing.T) {
	s := newSite(t, quiet)
	second, release := s.holdOld("m1")
	third := testutil.DialEdge(t, s.url)
	third.Hello("m1", secret)
	assert.Equal(t, edgegw.StatusReplaced, second.ExpectClosed())
	assert.True(t, s.gateway.Online("m1"))
	release()
	s.wait("m1", "connected", 2)
	assert.Equal(t, []string{
		"hello", "connected", "online", "hello", "disconnected", "hello", "connected",
	}, s.of("m1"))
	third.Send(report(1))
	s.wait("m1", "handle", 1)
	assert.True(t, s.gateway.Online("m1"))
}

// Whichever comes first, the turn must not get lost: the machine could never
// connect again.
func TestReplace_TheNewOneEndsJustWhenItGetsItsTurn_TheMachineIsNotBlocked(t *testing.T) {
	s := newSite(t, quiet)
	for round := range 100 {
		id := fmt.Sprint("m", round)
		_, release := s.holdOld(id)
		go s.gateway.Disconnect(id)
		release()
		s.wait(id, "offline", 1)
		s.connect(id)
		events := s.of(id)
		assert.Equal(t, count(events, "disconnected")+1, count(events, "connected"), "%v", events)
	}
}

func TestReplace_ManyAtOnce_OneIsLeft(t *testing.T) {
	const connections = 10
	s := newSite(t, quiet)
	var clients []*testutil.EdgeClient
	for range connections {
		clients = append(clients, testutil.DialEdge(t, s.url))
	}
	for _, c := range clients {
		go c.Hello("m1", secret)
	}
	s.wait("m1", "hello", connections)

	open := func() (left []*testutil.EdgeClient) {
		for _, c := range clients {
			if !c.Closed() {
				left = append(left, c)
			}
		}
		return left
	}
	// Send only works for one that has got its turn and is not replaced.
	require.Eventually(t, func() bool {
		return len(open()) == 1 && s.gateway.Send("m1", ack("s", 1)) == nil
	}, timeout, time.Millisecond)

	// The one that is left is the one that works.
	last := open()[0]
	testutil.Expect[*protocol.RecordsAck](last)
	last.Send(report(1))
	s.wait("m1", "handle", 1)

	events := slices.DeleteFunc(s.of("m1"), func(event string) bool { return event == "hello" })
	assert.Equal(t, 1, count(events, "online"))
	assert.Zero(t, count(events, "offline"))
	events = slices.DeleteFunc(events, func(event string) bool { return event == "online" })
	for i, event := range events[:len(events)-1] {
		assert.Equal(t, []string{"connected", "disconnected"}[i%2], event, "%v", events)
	}
}

func TestMachines_OneIsStuck_TheOthersGoOn(t *testing.T) {
	for _, stuck := range []string{"connected", "online", "handle", "seen", "disconnected", "offline"} {
		t.Run(stuck, func(t *testing.T) {
			o := quiet
			if stuck == "seen" {
				o.SeenInterval = 1
			}
			s := newSite(t, o)
			proceed := make(chan struct{})
			defer close(proceed) // before the gateway is closed
			hold := func(id string) {
				if id == "m1" {
					<-proceed
				}
			}
			switch stuck {
			case "connected":
				s.connected = func(_ context.Context, id string) error { hold(id); return nil }
			case "handle":
				s.handle = func(_ context.Context, id string, _ protocol.EdgeToCenter) error { hold(id); return nil }
			case "disconnected":
				s.disconnected = hold
			case "seen":
				s.seen = hold
			case "online":
				s.presence = func(id string) {
					if s.gateway.Online(id) {
						hold(id)
					}
				}
			case "offline":
				s.presence = func(id string) {
					if !s.gateway.Online(id) {
						hold(id)
					}
				}
			}
			c := testutil.DialEdge(t, s.url)
			c.Hello("m1", secret)
			if stuck != "connected" && stuck != "online" {
				s.wait("m1", "online", 1)
				c.Send(report(1))
			}
			if stuck == "disconnected" || stuck == "offline" {
				s.gateway.Disconnect("m1")
			}
			s.wait("m1", stuck, 1)

			other := s.connect("m2")
			other.Send(report(2))
			s.wait("m2", "handle", 1)
			require.NoError(t, s.gateway.Send("m2", ack("s", 1)))
			testutil.Expect[*protocol.RecordsAck](other)
			s.gateway.Disconnect("m2")
			s.wait("m2", "offline", 1)
		})
	}
}
