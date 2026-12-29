package testutil

import (
	"context"
	"net"
	"net/http"
	"sync"
)

// BreakingNetwork is a way to the server that breaks where the test wants it to: after
// so many bytes, which is usually in the middle of a message. What was on its way is
// lost, and as in reality neither end is told: the sender believes that it has sent it.
type BreakingNetwork struct {
	mu    sync.Mutex
	limit func() (in, out int)
	open  map[*breakingConn]struct{}
	split int
}

// Unbroken is the limit of a direction that does not break.
const Unbroken = 1 << 60

// Client returns an HTTP client that uses a new connection of the network for every
// request. It is good for web sockets too.
func (n *BreakingNetwork) Client() *http.Client {
	return &http.Client{Transport: &http.Transport{DialContext: n.dial, DisableKeepAlives: true}}
}

// Limit has each connection that begins from now on break after so many bytes to the
// client or from it. With nil they do not break.
func (n *BreakingNetwork) Limit(limit func() (in, out int)) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.limit = limit
}

// Cut has the open connections break after so many more bytes; with 0 they do so at
// once.
func (n *BreakingNetwork) Cut(in, out int) {
	n.mu.Lock()
	defer n.mu.Unlock()
	for c := range n.open {
		c.set(in, out)
	}
}

// Split returns how many writes of the client were cut in two.
func (n *BreakingNetwork) Split() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.split
}

func (n *BreakingNetwork) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	conn, err := (&net.Dialer{}).DialContext(ctx, network, addr)
	if err != nil {
		return nil, err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	c := &breakingConn{Conn: conn, network: n, in: Unbroken, out: Unbroken}
	if n.limit != nil {
		c.in, c.out = n.limit()
	}
	if n.open == nil {
		n.open = map[*breakingConn]struct{}{}
	}
	n.open[c] = struct{}{}
	return c, nil
}

func (n *BreakingNetwork) closed(c *breakingConn) {
	n.mu.Lock()
	defer n.mu.Unlock()
	delete(n.open, c)
}

type breakingConn struct {
	net.Conn
	network *BreakingNetwork

	mu      sync.Mutex
	in, out int // what may still pass
}

func (c *breakingConn) set(in, out int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.in, c.out = in, out
	if in <= 0 || out <= 0 {
		_ = c.Conn.Close()
	}
}

func (c *breakingConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	c.mu.Lock()
	defer c.mu.Unlock()
	if n >= c.in {
		n = max(c.in, 0)
		_ = c.Conn.Close()
	}
	c.in -= n
	if n == 0 && err == nil && len(b) > 0 {
		err = net.ErrClosed
	}
	return n, err
}

func (c *breakingConn) Write(b []byte) (int, error) {
	c.mu.Lock()
	passes := min(len(b), max(c.out, 0))
	c.out -= passes
	breaks := c.out <= 0
	c.mu.Unlock()
	n, err := c.Conn.Write(b[:passes])
	if !breaks || err != nil {
		return n, err
	}
	_ = c.Conn.Close()
	if passes > 0 && passes < len(b) {
		c.network.mu.Lock()
		c.network.split++
		c.network.mu.Unlock()
	}
	return len(b), nil
}

func (c *breakingConn) Close() error {
	c.network.closed(c)
	return c.Conn.Close()
}
