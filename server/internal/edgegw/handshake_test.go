package edgegw_test

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestNew_FillsInTheDefaults(t *testing.T) {
	assert.Equal(t, edgegw.Options{
		PingInterval: 10 * time.Second, PongTimeout: 30 * time.Second, HelloTimeout: 10 * time.Second,
		SeenInterval: time.Minute, WriteTimeout: 30 * time.Second, ServerVersion: "unknown",
	}, edgegw.New(nil, edgegw.Options{}).Options())
	assert.Equal(t, quiet, edgegw.New(nil, quiet).Options())
}

func TestHello_Accepted_IsAnsweredAndTheMachineComesOnline(t *testing.T) {
	s := newSite(t, quiet)
	s.hello = func(_ context.Context, h *protocol.Hello) (*protocol.HelloRejected, error) {
		assert.Equal(t, secret, h.Credential)
		return nil, nil
	}
	s.connected = func(context.Context, string) error {
		assert.False(t, s.gateway.Online("m1"), "only after Connected has returned")
		return nil
	}
	assert.False(t, s.gateway.Online("m1"))
	c := testutil.DialEdge(t, s.url)
	c.Hello("m1", secret)
	assert.Equal(t, "1.2.3", testutil.Expect[*protocol.HelloOK](c).ServerVersion)
	s.wait("m1", "online", 1)
	assert.Equal(t, []string{"hello", "connected", "online"}, s.of("m1"))
	assert.False(t, s.gateway.Online("m2"))
}

func TestHello_Rejected_IsAnsweredAndClosed(t *testing.T) {
	for _, reason := range []protocol.HelloRejectedReason{
		protocol.HelloRejectedReasonCredentialInvalid, protocol.HelloRejectedReasonProtocolMismatch,
	} {
		t.Run(string(reason), func(t *testing.T) {
			s := newSite(t, quiet)
			s.hello = func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) {
				return rejection(reason), nil
			}
			c := testutil.DialEdge(t, s.url)
			c.Hello("m1", secret)
			// Whatever the machine sends without waiting for the answer must not
			// cost it the answer.
			c.SendRaw(padded(encode(report(1)), 1<<20))
			assert.Equal(t, rejection(reason), testutil.Expect[*protocol.HelloRejected](c))
			c.ExpectClosed()
			assert.Empty(t, c.Unexpected())
			assert.Equal(t, []string{"hello"}, s.of("m1"))
			assert.False(t, s.gateway.Online("m1"))

			// The connection is not just cut, which could cost the answer too.
			conn := s.plain(nil)
			require.NoError(t, conn.Write(t.Context(), websocket.MessageText, hello("m1")))
			_, _, err := conn.Read(t.Context())
			require.NoError(t, err)
			_, _, err = conn.Read(t.Context())
			assert.Equal(t, websocket.StatusPolicyViolation, websocket.CloseStatus(err))
		})
	}
}

// The edge program stops for ever once it is told that its credential is not
// valid. That the database has failed must never look like that.
func TestHello_CannotBeChecked_IsNotAnswered(t *testing.T) {
	for name, hello := range map[string]func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error){
		"an error": func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) {
			return nil, errors.New("the database is down")
		},
		"an error and a rejection": func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) {
			return rejection(protocol.HelloRejectedReasonCredentialInvalid), errors.New("the database is down")
		},
		"a panic": func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) { panic("broken") },
		"a rejection that cannot be encoded": func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) {
			return &protocol.HelloRejected{}, nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, quiet)
			s.hello = hello
			c := testutil.DialEdge(t, s.url)
			c.Hello("m1", secret)
			c.ExpectClosed()
			assert.Empty(t, c.Unexpected())
			assert.Equal(t, []string{"hello"}, s.of("m1"))

			s.set(func() { s.hello = nil })
			s.connect("m1")
		})
	}
}

// Anybody can send something bad all the time. That must not hide from the owner
// that the server itself has a problem.
func TestHello_CannotBeChecked_IsLoggedBesideWhatStrangersCause(t *testing.T) {
	const message = "a machine cannot connect"
	s := newSite(t, quiet)
	s.hello = func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) {
		return nil, errors.New("the database is down")
	}
	stranger := testutil.DialEdge(t, s.url)
	stranger.SendRaw([]byte("{}"))
	require.Eventually(t, func() bool { return len(s.logged(message)) == 1 }, timeout, time.Millisecond)

	c := testutil.DialEdge(t, s.url)
	c.Hello("m1", secret)
	c.ExpectClosed()
	require.Eventually(t, func() bool { return len(s.logged(message)) == 2 }, timeout, time.Millisecond)
	assert.Contains(t, s.logged(message)[1]["reason"], "the hello cannot be checked")
}

func TestHello_DoesNotCome_IsClosed(t *testing.T) {
	o := quiet
	o.HelloTimeout = 20 * time.Millisecond
	s := newSite(t, o)
	c := testutil.DialEdge(t, s.url)
	c.ExpectClosed()
	assert.Empty(t, c.Unexpected())
}

func TestHello_TakesTooLongToCheck_IsClosedWithoutAnAnswer(t *testing.T) {
	o := quiet
	o.HelloTimeout = 200 * time.Millisecond
	s := newSite(t, o)
	s.hello = func(ctx context.Context, _ *protocol.Hello) (*protocol.HelloRejected, error) {
		waitFor(t, "the context of Hello ends", ctx.Done())
		return nil, ctx.Err()
	}
	c := testutil.DialEdge(t, s.url)
	c.Hello("m1", secret)
	c.ExpectClosed()
	assert.Empty(t, c.Unexpected())
}

func TestHello_SomethingElseComesFirst_IsClosedWithoutAnAnswer(t *testing.T) {
	for name, first := range map[string]struct {
		kind websocket.MessageType
		data []byte
	}{
		"another message":  {websocket.MessageText, encode(report(1))},
		"no JSON":          {websocket.MessageText, []byte(secret)},
		"nothing":          {websocket.MessageText, nil},
		"an invalid hello": {websocket.MessageText, []byte(`{"type":"hello","credential":"` + secret + `"}`)},
		"a binary hello":   {websocket.MessageBinary, hello("m1")},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, quiet)
			conn := s.plain(nil)
			require.NoError(t, conn.Write(t.Context(), first.kind, first.data))
			_, _, err := conn.Read(t.Context())
			assert.Error(t, err)
			assert.Empty(t, s.of("m1"))
		})
	}
}

func TestHello_OfMoreThan16KiB_IsClosedWithoutAnAnswer(t *testing.T) {
	s := newSite(t, quiet)
	c := testutil.DialEdge(t, s.url)
	c.SendRaw(padded(hello("m1"), 16<<10+1))
	c.ExpectClosed()
	assert.Empty(t, c.Unexpected())
	assert.Empty(t, s.of("m1"))

	c = testutil.DialEdge(t, s.url)
	c.SendRaw(padded(hello("m1"), 16<<10))
	testutil.Expect[*protocol.HelloOK](c)
}

// Only browsers have an origin, and a proxy may add one.
func TestAccept_AnyOrigin_AndNoCompression(t *testing.T) {
	s := newSite(t, quiet)
	conn, res, err := websocket.Dial(t.Context(), s.url, &websocket.DialOptions{
		HTTPHeader:      http.Header{"Origin": {"https://elsewhere.example"}},
		CompressionMode: websocket.CompressionContextTakeover,
	})
	require.NoError(t, err)
	defer func() { _ = conn.CloseNow() }()
	assert.Empty(t, res.Header.Get("Sec-WebSocket-Extensions"))
}

func TestAccept_NoWebSocket_IsRefused(t *testing.T) {
	s := newSite(t, quiet)
	res, err := http.Get(s.url)
	require.NoError(t, err)
	defer func() { _ = res.Body.Close() }()
	assert.Equal(t, http.StatusUpgradeRequired, res.StatusCode)
}
