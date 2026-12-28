package testutil

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// lined returns both ends of a connection of the network.
func lined(t *testing.T, n *BreakingNetwork) (client, server net.Conn) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer func() { _ = l.Close() }()
	client, err = n.dial(t.Context(), "tcp", l.Addr().String())
	require.NoError(t, err)
	server, err = l.Accept()
	require.NoError(t, err)
	t.Cleanup(func() { _, _ = client.Close(), server.Close() })
	return client, server
}

func TestBreakingNetwork_LosesTheRest_AndTellsNobody(t *testing.T) {
	n := &BreakingNetwork{}
	n.Limit(func() (in, out int) { return Unbroken, 5 })
	client, server := lined(t, n)
	sent, err := client.Write([]byte("abc"))
	require.NoError(t, err)
	assert.Equal(t, 3, sent)
	assert.Zero(t, n.Split())
	sent, err = client.Write([]byte("defg"))
	require.NoError(t, err, "as if it had arrived")
	assert.Equal(t, 4, sent)
	assert.Equal(t, 1, n.Split())
	received, err := io.ReadAll(server)
	require.NoError(t, err)
	assert.Equal(t, "abcde", string(received))
	_, err = client.Write([]byte("h"))
	assert.Error(t, err)

	n.Limit(func() (in, out int) { return 2, Unbroken })
	client, server = lined(t, n)
	_, err = server.Write([]byte("xyz"))
	require.NoError(t, err)
	received, err = io.ReadAll(client)
	assert.Error(t, err)
	assert.Equal(t, "xy", string(received))
}

func TestBreakingNetwork_CutsWhatIsOpen(t *testing.T) {
	n := &BreakingNetwork{}
	client, server := lined(t, n)
	other, _ := lined(t, n)
	require.NoError(t, other.Close())
	n.Cut(Unbroken, 1)
	_, err := client.Write([]byte("ab"))
	require.NoError(t, err)
	received, err := io.ReadAll(server)
	require.NoError(t, err)
	assert.Equal(t, "a", string(received))

	client, server = lined(t, n) // it is not for those that come later
	n.Cut(0, 0)
	_, err = client.Read(make([]byte, 1)) // at once, without any traffic
	assert.Error(t, err)
	_, err = server.Read(make([]byte, 1))
	assert.Error(t, err)
}

func TestBreakingNetwork_Requests(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(strings.Repeat("x", 1000)))
	}))
	defer server.Close()
	n := &BreakingNetwork{}
	get := func() (int, error) {
		res, err := n.Client().Get(server.URL)
		if err != nil {
			return 0, err
		}
		defer func() { _ = res.Body.Close() }()
		body, err := io.ReadAll(res.Body)
		return len(body), err
	}
	size, err := get()
	require.NoError(t, err)
	assert.Equal(t, 1000, size)
	n.Limit(func() (in, out int) { return 500, Unbroken })
	size, err = get()
	assert.Error(t, err)
	assert.Less(t, size, 500)
	n.Limit(nil)
	_, err = get()
	assert.NoError(t, err)
	require.Eventually(t, func() bool {
		n.mu.Lock()
		defer n.mu.Unlock()
		return len(n.open) == 0 // nothing is kept of connections that are closed
	}, 20*time.Second, time.Millisecond)
}

func TestBrowser_UsesTheNetworkForEverything(t *testing.T) {
	server, url := serve(t, untilClosed), ""
	n := &BreakingNetwork{}
	b := NewBrowser(t, server, func() string { return url })
	b.Use(n)
	_, err := b.TryConnect()
	assert.Error(t, err, "there is no server")

	url = server
	c, err := b.TryConnect()
	require.NoError(t, err)
	n.Cut(0, 0)
	c.ExpectClosed()

	n.Limit(func() (in, out int) { return 0, 0 })
	_, err = b.TryConnect()
	assert.Error(t, err)
	assert.Equal(t, NoAnswer, b.Send("GET", "/me", "").Code)
}

func TestSimEdge_AMessageThatArrivesInPart(t *testing.T) {
	s := newScripted(t)
	ends := make(chan SimInterrupted, 10)
	n := &BreakingNetwork{}
	s.edgeWith(SimEdgeOptions{HTTP: n.Client(), Interrupted: func(i SimInterrupted) { ends <- i }})
	s.accept()
	read[*protocol.CommandsState](s)
	n.Cut(20, Unbroken)
	s.command(protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: "/"})
	s.conn.ended(t)
	assert.Equal(t, SimInterrupted{Half: true}, Receive(t, "the end", ends))
	s.accept() // by itself
}
