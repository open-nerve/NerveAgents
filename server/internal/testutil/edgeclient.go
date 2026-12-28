package testutil

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const maxEdgeMessage = 4 << 20 // what an edge program accepts from the server

// EdgeClient is the connection of a simulated edge program. It does what the
// test tells it to do and nothing by itself, except that it answers pings. A
// message of the server that is not in the protocol fails the test.
type EdgeClient struct {
	t       testing.TB
	conn    *websocket.Conn
	timeout time.Duration // of everything that waits
	closed  chan struct{} // closed when the connection has ended and all of it is read

	mu       sync.Mutex
	received []protocol.CenterToEdge // that no Expect has taken
	changed  chan struct{}           // closed when there are more
}

// DialEdge connects to the edge gateway at url, which may begin with http or ws.
// The connection ends with the test.
func DialEdge(t *testing.T, url string) *EdgeClient {
	t.Helper()
	c := &EdgeClient{t: t, timeout: 20 * time.Second, closed: make(chan struct{}), changed: make(chan struct{})}
	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatalf("connect to the edge gateway: %v", err)
	}
	conn.SetReadLimit(maxEdgeMessage)
	c.conn = conn
	go c.read()
	t.Cleanup(func() {
		c.Close()
		<-c.closed
	})
	return c
}

func (c *EdgeClient) read() {
	defer close(c.closed)
	for {
		_, data, err := c.conn.Read(context.Background())
		if err != nil {
			return
		}
		m, err := protocol.DecodeCenterToEdge(data)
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

// Hello introduces the machine, as this version of the edge program. The answer
// is for Expect.
func (c *EdgeClient) Hello(machineID, credential string) {
	c.t.Helper()
	c.Send(&protocol.Hello{
		Type: protocol.HelloTypeHello, ProtocolVersion: protocol.Version, EdgeVersion: "test",
		MachineID: machineID, Credential: credential,
	})
}

// Send sends a message, which has to be valid. As in reality, that it is sent
// does not mean that it arrives: the server may be closing the connection.
func (c *EdgeClient) Send(m protocol.EdgeToCenter) {
	c.t.Helper()
	data, err := protocol.EncodeEdgeToCenter(m)
	if err != nil {
		c.t.Fatalf("encode a message of the edge program: %T: %v", m, err)
	}
	c.SendRaw(data)
}

// SendRaw sends b as one text message, whatever it is.
func (c *EdgeClient) SendRaw(b []byte) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()
	if err := c.conn.Write(ctx, websocket.MessageText, b); err != nil {
		c.t.Logf("a message of the edge program was not sent: %v", err)
	}
}

// Expect returns the next message of this type, among those received before the
// call too, and leaves all others for later calls. The test ends if there is none
// in time, or the connection ends without one.
func Expect[T protocol.CenterToEdge](c *EdgeClient) T {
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

func take[T protocol.CenterToEdge](c *EdgeClient) (found *T, others int, changed <-chan struct{}) {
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

// Unexpected returns the messages received so far that no Expect has taken.
func (c *EdgeClient) Unexpected() []protocol.CenterToEdge {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.received)
}

// ExpectClosed waits until the server has ended the connection. By then all that
// it has sent before is received.
func (c *EdgeClient) ExpectClosed() {
	c.t.Helper()
	select {
	case <-c.closed:
	case <-time.After(c.timeout):
		c.t.Fatalf("the server has not closed the connection within %v", c.timeout)
	}
}

// Closed reports whether the connection has ended.
func (c *EdgeClient) Closed() bool {
	select {
	case <-c.closed:
		return true
	default:
		return false
	}
}

// Close cuts the connection without telling the server, as when the edge program
// is killed.
func (c *EdgeClient) Close() { _ = c.conn.CloseNow() }
