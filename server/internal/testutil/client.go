package testutil

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// client is a connection to a web socket of the server: what a simulated edge
// program and a simulated web page have in common. It does what the test tells it
// to do and nothing by itself, except that it answers pings. A message of the server
// that is not in the protocol fails the test.
type client struct {
	t       testing.TB
	conn    *websocket.Conn
	timeout time.Duration // of everything that waits
	decode  func([]byte) (any, error)
	closed  chan struct{} // closed when the connection has ended and all of it is read
	ending  error         // why it has ended; not before that

	mu       sync.Mutex
	received []any         // that nobody has taken
	changed  chan struct{} // closed when there are more, or the connection has ended
}

// dial connects to url, which may begin with http or ws, by way of from, or of
// nothing special if that is nil. The connection ends with the test. If there is an
// answer that refuses it, that is returned with the error; as much of its body as an
// error of the server has can be read.
func dial(t *testing.T, from *http.Client, url string, header http.Header, maxMessage int64, decode func([]byte) (any, error)) (*client, *http.Response, error) {
	t.Helper()
	c := &client{
		t: t, timeout: 20 * time.Second, decode: decode, closed: make(chan struct{}), changed: make(chan struct{}),
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()
	conn, res, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPClient: from, HTTPHeader: header}) //nolint:bodyclose // the library has read it
	if err != nil {
		return nil, res, fmt.Errorf("connect to the server: %w", err)
	}
	conn.SetReadLimit(maxMessage)
	c.conn = conn
	go c.read()
	t.Cleanup(func() {
		c.Close()
		<-c.closed
	})
	return c, nil, nil
}

func (c *client) read() {
	defer func() {
		close(c.closed)
		c.mu.Lock()
		defer c.mu.Unlock()
		close(c.changed)
	}()
	for {
		_, data, err := c.conn.Read(context.Background())
		if err != nil {
			c.ending = err
			return
		}
		m, err := c.decode(data)
		if err != nil {
			c.t.Errorf("the server sent a message that is not in the protocol: %v", err)
			continue
		}
		c.mu.Lock()
		c.received = append(c.received, m)
		close(c.changed)
		c.changed = make(chan struct{})
		c.mu.Unlock()
	}
}

// SendRaw sends b as one text message, whatever it is. As in reality, that it is
// sent does not mean that it arrives: the server may be closing the connection.
func (c *client) SendRaw(b []byte) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()
	if err := c.conn.Write(ctx, websocket.MessageText, b); err != nil {
		c.t.Logf("a message was not sent: %v", err)
	}
}

// expect returns the next message of this type, among those received before the
// call too, and leaves all others for later calls. The test ends if there is none
// in time, or the connection ends without one.
func expect[T any](c *client) T {
	c.t.Helper()
	deadline := time.After(c.timeout)
	for {
		ended := c.Closed() // before looking, as messages could come in between
		found, others, changed := take[T](c)
		if found != nil {
			return *found
		}
		if ended {
			c.t.Fatalf("the connection has ended without a %T; %d other messages were received", *new(T), others)
		}
		select {
		case <-changed:
		case <-c.closed:
		case <-deadline:
			c.t.Fatalf("no %T within %v; %d other messages were received", *new(T), c.timeout, others)
		}
	}
}

func take[T any](c *client) (found *T, others int, changed <-chan struct{}) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, m := range c.received {
		if m, ok := m.(T); ok {
			c.received = slices.Delete(c.received, i, i+1)
			return &m, 0, nil
		}
	}
	return nil, len(c.received), c.changed
}

// takeAll returns the messages received so far that nobody has taken, and takes them.
// changed is closed when there are more, or when the connection has ended.
func (c *client) takeAll() (messages []any, changed <-chan struct{}) {
	c.mu.Lock()
	defer c.mu.Unlock()
	messages, c.received = c.received, nil
	return messages, c.changed
}

// left returns the messages received so far that nobody has taken.
func (c *client) left() []any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.received)
}

// ExpectClosed waits until the server has ended the connection, and returns the
// status that it has given for that, or -1. By then all that it has sent before is
// received.
func (c *client) ExpectClosed() websocket.StatusCode {
	c.t.Helper()
	select {
	case <-c.closed:
	case <-time.After(c.timeout):
		c.t.Fatalf("the server has not closed the connection within %v", c.timeout)
	}
	return websocket.CloseStatus(c.ending)
}

// Closed reports whether the connection has ended.
func (c *client) Closed() bool {
	select {
	case <-c.closed:
		return true
	default:
		return false
	}
}

// Close cuts the connection without telling the server, as when the program at this
// end is killed.
func (c *client) Close() { _ = c.conn.CloseNow() }
