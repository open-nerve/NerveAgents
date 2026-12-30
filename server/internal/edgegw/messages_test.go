package edgegw_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestHandle_OneAfterTheOther_InTheOrderOfArrival(t *testing.T) {
	const messages = 300
	s := newSite(t, quiet)
	first := make(chan struct{})
	s.handle = func(context.Context, string, protocol.EdgeToCenter) error { <-first; return nil }
	c := s.connect("m1")
	var want []string
	for n := range messages {
		c.Send(report(n))
		want = append(want, fmt.Sprint(n))
	}
	s.wait("m1", "handle", 1)
	close(first)
	s.wait("m1", "handle", messages)
	assert.Equal(t, want, numbers(s.received()))
}

// Messages can follow the hello at once.
func TestHandle_NotBeforeConnectedHasReturned(t *testing.T) {
	s := newSite(t, quiet)
	proceed := make(chan struct{})
	s.connected = func(context.Context, string) error { <-proceed; return nil }
	c := testutil.DialEdge(t, s.url)
	c.Hello("m1", secret)
	c.Send(report(1))
	testutil.Expect[*protocol.HelloOK](c)
	s.wait("m1", "connected", 1)
	close(proceed)
	s.wait("m1", "handle", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "handle"}, s.of("m1"))
}

func TestCallback_Fails_TheConnectionIsClosed(t *testing.T) {
	broken := errors.New("broken")
	for name, tt := range map[string]struct {
		arrange func(s *site)
		want    []string
	}{
		"Handle returns an error": {
			func(s *site) {
				s.handle = func(context.Context, string, protocol.EdgeToCenter) error { return broken }
			},
			[]string{"hello", "connected", "online", "handle", "disconnected", "offline"},
		},
		"Handle panics": {
			func(s *site) {
				s.handle = func(context.Context, string, protocol.EdgeToCenter) error { panic(secret) }
			},
			[]string{"hello", "connected", "online", "handle", "disconnected", "offline"},
		},
		"Connected returns an error": {
			func(s *site) { s.connected = func(context.Context, string) error { return broken } },
			[]string{"hello", "connected", "disconnected"},
		},
		"Connected panics": {
			func(s *site) { s.connected = func(context.Context, string) error { panic(secret) } },
			[]string{"hello", "connected", "disconnected"},
		},
		"Disconnected panics": {
			func(s *site) {
				s.handle = func(context.Context, string, protocol.EdgeToCenter) error { return broken }
				s.disconnected = func(string) { panic(secret) }
			},
			[]string{"hello", "connected", "online", "handle", "disconnected", "offline"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, quiet)
			tt.arrange(s)
			c := testutil.DialEdge(t, s.url)
			c.Hello("m1", secret)
			c.Send(report(1))
			c.ExpectClosed()
			s.wait("m1", tt.want[len(tt.want)-1], 1)

			s.set(func() { s.connected, s.handle, s.disconnected = nil, nil, nil })
			s.connect("m1") // the machine is not blocked
			assert.Equal(t, append(tt.want, "hello", "connected", "online"), s.of("m1"))
		})
	}
}

// Whoever is stuck in a callback has to learn that nobody waits for it any more.
func TestCallback_TheMachineGoesAway_ItsContextEnds(t *testing.T) {
	stuck := func(t *testing.T, ctx context.Context) error {
		waitFor(t, "the context ends", ctx.Done())
		return ctx.Err()
	}
	for name, end := range map[string]func(s *site, c *testutil.EdgeClient){
		"it closes the connection": func(_ *site, c *testutil.EdgeClient) { c.Close() },
		"it is cut off":            func(s *site, _ *testutil.EdgeClient) { s.gateway.Disconnect("m1") },
	} {
		t.Run("Connected, "+name, func(t *testing.T) {
			s := newSite(t, quiet)
			s.connected = func(ctx context.Context, _ string) error { return stuck(t, ctx) }
			c := testutil.DialEdge(t, s.url)
			c.Hello("m1", secret)
			s.wait("m1", "connected", 1)
			end(s, c)
			s.wait("m1", "disconnected", 1)
			s.set(func() { s.connected = nil })
			s.connect("m1")
			assert.Equal(t, []string{"hello", "connected", "disconnected", "hello", "connected", "online"}, s.of("m1"))
		})
		t.Run("Handle, "+name, func(t *testing.T) {
			s := newSite(t, quiet)
			s.handle = func(ctx context.Context, _ string, _ protocol.EdgeToCenter) error { return stuck(t, ctx) }
			c := s.connect("m1")
			c.Send(report(1))
			s.wait("m1", "handle", 1)
			end(s, c)
			s.wait("m1", "offline", 1)
			assert.Equal(t, []string{"hello", "connected", "online", "handle", "disconnected", "offline"}, s.of("m1"))
		})
	}
}

func TestReceive_4MiBIsTheLimit_AndWhatIsLongerEndsTheConnection(t *testing.T) {
	s := newSite(t, quiet)
	c := s.connect("m1")
	c.SendRaw(padded(encode(report(1)), 4<<20))
	s.wait("m1", "handle", 1)
	c.SendRaw(padded(encode(report(2)), 4<<20+1))
	c.ExpectClosed()
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"1"}, numbers(s.received()))
}

// ignored returns the lines of the log about messages that were ignored.
func (s *site) ignored() []map[string]any { return s.logged("a message of a machine is ignored") }

func TestReceive_WhatCannotBeUsed_DoesNotLeakItsContent(t *testing.T) {
	const content = "what-the-user-wrote"
	for name, tt := range map[string]struct {
		message      string
		binary       bool
		kind, reason string
	}{
		"no JSON":      {message: content, kind: "unknown", reason: "invalid_json"},
		"empty":        {message: "", kind: "unknown", reason: "invalid_json"},
		"no object":    {message: `["` + content + `"]`, kind: "unknown", reason: "unknown_type"},
		"unknown type": {message: `{"type":"` + content + `"}`, kind: "unknown", reason: "unknown_type"},
		"a field is wrong": {
			message: `{"type":"session_info","sessionId":"s","title":["` + content + `"]}`,
			kind:    "session_info", reason: "invalid_message at /title: type",
		},
		"the type comes last": {
			message: `{"` + content + `":{"type":"live"},"type":"session_info"}`,
			kind:    "session_info", reason: "invalid_message at /: ",
		},
		"beyond a limit": {
			message: `{"type":"` + content + `","n":[` + strings.Repeat("1,", 10_000) + `1]}`,
			kind:    "unknown", reason: "invalid_message at /: items",
		},
		"binary":       {message: string(encode(report(0))), binary: true, kind: "unknown", reason: "binary"},
		"second hello": {message: string(hello("m1")), kind: "hello", reason: "hello after the handshake"},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, quiet)
			conn := s.deaf("m1")
			kind := websocket.MessageText
			if tt.binary {
				kind = websocket.MessageBinary
			}
			require.NoError(t, conn.Write(t.Context(), kind, []byte(tt.message)))
			if tt.kind == "unknown" {
				s.wait("m1", "offline", 1)
				assert.Empty(t, s.received())
				assert.NotContains(t, s.log.String(), content)
				return
			}
			require.NoError(t, conn.Write(t.Context(), websocket.MessageText, encode(report(1))))
			s.wait("m1", "handle", 1)
			assert.Equal(t, []string{"1"}, numbers(s.received()))
			assert.Equal(t, []string{"hello", "connected", "online", "handle"}, s.of("m1"))

			lines := s.ignored()
			require.Len(t, lines, 1)
			assert.Equal(t, "m1", lines[0]["machine"])
			assert.Equal(t, tt.kind, lines[0]["kind"])
			assert.EqualValues(t, len(tt.message), lines[0]["size"])
			assert.Contains(t, lines[0]["reason"], tt.reason)
			assert.NotContains(t, s.log.String(), content)
		})
	}
}

// A faulty edge program can send any number of them.
func TestReceive_ManyIgnoredMessages_AreOneLineASecond(t *testing.T) {
	const messages = 500
	s := newSite(t, quiet)
	start := time.Now()
	c := s.connect("m1")
	other := s.connect("m2")
	for n := range messages {
		if n == messages/2 {
			c = s.connect("m1") // which does not start the count anew
		}
		c.SendRaw([]byte(`{"type":"session_info"}`))
	}
	other.SendRaw([]byte(`{"type":"session_info"}`))
	c.Send(report(1))
	other.Send(report(2))
	s.wait("m1", "handle", 1)
	s.wait("m2", "handle", 1)
	seconds := int(time.Since(start) / time.Second)

	lines := map[any]int{}
	for _, line := range s.ignored() {
		lines[line["machine"]]++
	}
	assert.GreaterOrEqual(t, lines["m1"], 1)
	assert.LessOrEqual(t, lines["m1"], 1+seconds)
	assert.Equal(t, 1, lines["m2"], "each machine has its own limit")
}

func TestSend_NoConnection_IsErrOffline(t *testing.T) {
	s := newSite(t, quiet)
	assert.ErrorIs(t, s.gateway.Send("m1", ack("s", 1)), edgegw.ErrOffline)
	c := s.connect("m1")
	assert.NoError(t, s.gateway.Send("m1", ack("s", 1)))
	assert.ErrorIs(t, s.gateway.Send("m2", ack("s", 1)), edgegw.ErrOffline)
	c.Close()
	s.wait("m1", "offline", 1)
	assert.ErrorIs(t, s.gateway.Send("m1", ack("s", 1)), edgegw.ErrOffline)
}

func TestSend_FromConnected_ComesRightAfterTheAnswerToTheHello(t *testing.T) {
	s := newSite(t, quiet)
	s.connected = func(_ context.Context, id string) error { return s.gateway.Send(id, ack("s", 1)) }
	conn := s.plain(nil)
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, hello("m1")))
	for _, want := range []string{"hello_ok", "records_ack"} {
		_, data, err := conn.Read(t.Context())
		require.NoError(t, err)
		assert.Contains(t, string(data), want)
	}
}

func TestSend_AtTheSameTime_KeepsMessagesWhole(t *testing.T) {
	const senders, messages = 8, 100 // together less than the queue
	s := newSite(t, quiet)
	c := s.connect("m1")
	for sender := range senders {
		go func() {
			for n := range messages {
				assert.NoError(t, s.gateway.Send("m1", ack(fmt.Sprint(sender), n+1)))
			}
		}()
	}
	next := map[string]int{}
	for range senders * messages {
		m := testutil.Expect[*protocol.RecordsAck](c)
		next[m.SessionID]++
		assert.Equal(t, next[m.SessionID], m.AckedSeq, "of each sender in its order")
	}
	assert.Len(t, next, senders)
}

const queue = 1024

func TestSend_NobodyReads_NeverBlocksAndClosesOnceTheQueueIsFull(t *testing.T) {
	s := newSite(t, quiet)
	s.deaf("m1")
	large := prompt(1 << 20)
	sent := make(chan int, 1)
	go func() {
		n := 0
		for ; n < 12; n++ { // more than the network takes before anything waits
			if s.gateway.Send("m1", large) != nil {
				break
			}
		}
		for s.gateway.Send("m1", ack("s", 1)) == nil {
			n++
		}
		sent <- n
	}()
	assert.GreaterOrEqual(t, waitFor(t, "Send reports that the connection is closed", sent), queue)
	s.wait("m1", "offline", 1)
	assert.Equal(t, []string{"hello", "connected", "online", "disconnected", "offline"}, s.of("m1"))
	assert.ErrorIs(t, s.gateway.Send("m1", ack("s", 1)), edgegw.ErrOffline)
}

func TestSend_TheQueueHolds1024Messages(t *testing.T) {
	s := newSite(t, quiet)
	c := s.connect("m1")
	s.network.Lock()
	sent := 0
	for s.gateway.Send("m1", ack("s", 1)) == nil {
		sent++
	}
	s.network.Unlock()
	assert.Contains(t, []int{queue, queue + 1}, sent) // one more if one is just being written
	assert.EqualValues(t, -1, c.ExpectClosed())
	s.wait("m1", "offline", 1)
}

// While a message is being written, signs of life are not asked for, so nothing
// else would end this.
func TestSend_NobodyReads_ClosesAfterTheWriteTimeout(t *testing.T) {
	o := quiet
	o.WriteTimeout = 100 * time.Millisecond
	s := newSite(t, o)
	s.deaf("m1")
	message := prompt(1 << 20)
	for range 20 { // more than the network takes
		if s.gateway.Send("m1", message) != nil {
			break
		}
	}
	s.wait("m1", "offline", 1)
	assert.Equal(t, 1, count(s.of("m1"), "disconnected"))
	assert.Contains(t, s.disconnections(1)[0], "cannot write to the machine")
}

func TestSend_MessageThatTheMachineWouldNotAccept_IsRefused(t *testing.T) {
	s := newSite(t, quiet)
	c := s.connect("m1")
	for name, m := range map[string]protocol.CenterToEdge{
		"invalid":  &protocol.RecordsAck{},
		"nothing":  nil,
		"too long": prompt(4 << 20),
	} {
		err := s.gateway.Send("m1", m)
		assert.Error(t, err, name)
		assert.NotErrorIs(t, err, edgegw.ErrOffline, name)
	}
	require.NoError(t, s.gateway.Send("m1", ack("s", 1)))
	testutil.Expect[*protocol.RecordsAck](c)
	assert.Empty(t, c.Unexpected())
	assert.Equal(t, []string{"hello", "connected", "online"}, s.of("m1"))
}

func TestReceive_BrokenReliableFrameEndsTheConnection(t *testing.T) {
	for _, frame := range [][]byte{
		[]byte(`{"type":"records","records":[]}`),
		[]byte(`{"type":"records"`),
		[]byte(`{"type":"records","type":"live"}`),
		padded([]byte(`{"type":"records"}`), 4<<20+1),
	} {
		s := newSite(t, quiet)
		c := s.connect("m1")
		c.SendRaw(frame)
		c.ExpectClosed()
		s.wait("m1", "offline", 1)
		assert.Empty(t, s.received())
	}
}

func TestReceive_UnusableDetailDoesNotEndConnection(t *testing.T) {
	s := newSite(t, quiet)
	c := s.connect("m1")
	bad := []byte(`{"type":"tool_detail_result","requestId":"query","sessionId":"s","turnId":"t","callKey":"k","bindingVersion":1,"ok":true,"detail":false}`)
	c.SendRaw(bad)
	c.SendRaw(padded(bad, 256<<10+1))
	c.SendRaw([]byte(`{"type":"tool_detail_result","requestId":"untrusted/path"}`))
	c.Send(report(1))
	s.wait("m1", "handle", 3)
	received := s.received()
	require.Len(t, received, 3)
	for _, reply := range received[:2] {
		require.IsType(t, &protocol.ToolDetailResult{}, reply)
		result := reply.(*protocol.ToolDetailResult)
		assert.Equal(t, protocol.ToolIdentifier("query"), result.RequestID)
		assert.False(t, result.OK)
		require.NotNil(t, result.Reason)
		assert.Equal(t, protocol.ToolReadFailureUnavailable, *result.Reason)
		assert.Nil(t, result.Detail)
	}
	assert.IsType(t, &protocol.SessionInfo{}, received[2])
	assert.NotContains(t, s.log.String(), "untrusted/path")
}

func TestHandle_ReplacedConnectionCannotReceiveAnOldReply(t *testing.T) {
	s := newSite(t, quiet)
	contexts := make(chan context.Context, 2)
	s.handle = func(ctx context.Context, _ string, _ protocol.EdgeToCenter) error {
		contexts <- context.WithoutCancel(ctx)
		return nil
	}
	c := s.connect("m1")
	c.Send(report(1))
	old := testutil.Receive(t, "the original callback", contexts)
	next := s.connect("m1")
	next.Send(report(2))
	now := testutil.Receive(t, "the new callback", contexts)
	require.ErrorIs(t, s.gateway.Reply(old, "m1", ack("s1", 1)), edgegw.ErrOffline)
	require.ErrorIs(t, s.gateway.Reply(t.Context(), "m1", ack("s1", 1)), edgegw.ErrOffline)
	require.NoError(t, s.gateway.Reply(now, "m1", ack("s2", 3)))
	require.Equal(t, "s2", testutil.Expect[*protocol.RecordsAck](next).SessionID)
	assert.Empty(t, next.Unexpected())
}
