package testutil

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// serveEdge runs a server that does with each connection what serve says, then
// cuts it.
func serveEdge(t *testing.T, serve func(ctx context.Context, conn *websocket.Conn)) (url string) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if !assert.NoError(t, err) {
			return
		}
		defer func() { _ = conn.CloseNow() }()
		serve(t.Context(), conn)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

func write(ctx context.Context, t *testing.T, conn *websocket.Conn, messages ...string) {
	for _, m := range messages {
		assert.NoError(t, conn.Write(ctx, websocket.MessageText, []byte(m)))
	}
}

// untilClosed reads until the other end is gone.
func untilClosed(ctx context.Context, conn *websocket.Conn) {
	for {
		if _, _, err := conn.Read(ctx); err != nil {
			return
		}
	}
}

const (
	helloOK  = `{"type":"hello_ok","serverVersion":"1"}`
	goneOne  = `{"type":"session_gone","sessionId":"1"}`
	goneTwo  = `{"type":"session_gone","sessionId":"2"}`
	notValid = `{"type":"session_gone"}`
)

func TestEdgeClient_SendsWhatItIsTold(t *testing.T) {
	received := make(chan string, 2)
	c := DialEdge(t, serveEdge(t, func(ctx context.Context, conn *websocket.Conn) {
		for range 2 {
			_, data, err := conn.Read(ctx)
			assert.NoError(t, err)
			received <- string(data)
		}
		untilClosed(ctx, conn)
	}))
	c.Hello("m1", "secret")
	c.SendRaw([]byte("no JSON"))

	hello, err := protocol.Decode[protocol.Hello]("Hello", []byte(<-received))
	require.NoError(t, err)
	assert.Equal(t, "m1", hello.MachineID)
	assert.Equal(t, "secret", hello.Credential)
	assert.Equal(t, protocol.Version, hello.ProtocolVersion)
	assert.Equal(t, "no JSON", <-received)
}

func TestExpect_TakesTheNextOfItsType_AndLeavesTheOthers(t *testing.T) {
	c := DialEdge(t, serveEdge(t, func(ctx context.Context, conn *websocket.Conn) {
		write(ctx, t, conn, goneOne, helloOK, goneTwo)
	}))
	assert.Equal(t, "1", Expect[*protocol.HelloOK](c).ServerVersion)
	c.ExpectClosed() // what came before can still be taken
	assert.Len(t, c.Unexpected(), 2)
	assert.Equal(t, "1", Expect[*protocol.SessionGone](c).SessionID)
	assert.Equal(t, "2", Expect[*protocol.SessionGone](c).SessionID)
	assert.Empty(t, c.Unexpected())
}

func TestEdgeClient_WhatDoesNotHappen_FailsTheTest(t *testing.T) {
	silent := func(ctx context.Context, conn *websocket.Conn) { untilClosed(ctx, conn) }
	for name, tt := range map[string]struct {
		serve  func(ctx context.Context, conn *websocket.Conn)
		expect func(c *EdgeClient)
	}{
		"no such message in time": {
			serve:  func(ctx context.Context, conn *websocket.Conn) { write(ctx, t, conn, goneOne); silent(ctx, conn) },
			expect: func(c *EdgeClient) { Expect[*protocol.HelloOK](c) },
		},
		"the connection ends before": {
			serve:  func(ctx context.Context, conn *websocket.Conn) { write(ctx, t, conn, goneOne) },
			expect: func(c *EdgeClient) { c.timeout = time.Hour; Expect[*protocol.HelloOK](c) },
		},
		"the connection stays open": {serve: silent, expect: (*EdgeClient).ExpectClosed},
		"a message that cannot be sent": {
			serve: silent, expect: func(c *EdgeClient) { c.Send(&protocol.Hello{}) },
		},
		"a message of the server that is not in the protocol": {
			serve:  func(ctx context.Context, conn *websocket.Conn) { write(ctx, t, conn, notValid) },
			expect: func(c *EdgeClient) { c.timeout = time.Hour; c.ExpectClosed() },
		},
	} {
		t.Run(name, func(t *testing.T) {
			// The connection begins with the first message, so that the
			// stand-in is in place before the client can report anything.
			begin := make(chan struct{})
			c := DialEdge(t, serveEdge(t, func(ctx context.Context, conn *websocket.Conn) {
				<-begin
				tt.serve(ctx, conn)
			}))
			f := &failures{TB: t}
			c.t, c.timeout = f, 50*time.Millisecond
			close(begin)
			ended := make(chan struct{})
			go func() {
				defer close(ended)
				tt.expect(c)
			}()
			<-ended
			assert.True(t, f.failed)
		})
	}
}

func TestEdgeClient_AnswersPings(t *testing.T) {
	answered := make(chan error, 1)
	c := DialEdge(t, serveEdge(t, func(ctx context.Context, conn *websocket.Conn) {
		reading := conn.CloseRead(ctx)
		answered <- conn.Ping(reading)
	}))
	require.NoError(t, <-answered)
	c.ExpectClosed()
}
