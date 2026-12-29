package edgegw

import (
	"bufio"
	"context"
	"net"
	"net/http"
	"time"

	"github.com/coder/websocket"
)

// takeover hands the network connection of a request to the library, and keeps
// hold of it.
type takeover struct {
	http.ResponseWriter
	c *conn
}

func (t takeover) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	raw, buffered, err := http.NewResponseController(t.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	t.c.raw = raw
	return heardConn{raw, t.c}, buffered, nil
}

// heardConn notes everything that arrives as a sign of life. The library only
// tells of whole messages and pongs. But a large message can take longer than
// PongTimeout on a slow line, and while a machine sends one in a single frame,
// it cannot answer pings.
type heardConn struct {
	net.Conn
	c *conn
}

func (h heardConn) Read(p []byte) (int, error) {
	n, err := h.Conn.Read(p)
	if n > 0 {
		h.c.hear()
	}
	return n, err
}

// Control frames, by RFC 6455 section 5.5.
//
// The library could send them itself, but gives each of them five seconds and
// closes the connection after that. They cannot overtake a message, and a long
// one takes longer than that on its way to a slow machine. So they are written
// here, between the messages, and wait as long as it takes. No pong can come
// meanwhile, so that time does not count for PongTimeout, only for WriteTimeout.
// Whatever the library writes at the same time, which is only a close frame, is
// a single Write too, so the two cannot mix.
const (
	opClose = 0x8
	opPing  = 0x9
	opPong  = 0xA

	finalFrame = 0x80
)

func (c *conn) writeControl(opcode byte, payload []byte) error {
	// A server does not mask what it sends.
	frame := append([]byte{finalFrame | opcode, byte(len(payload))}, payload...) //nolint:gosec // at most 125 bytes
	return c.inTime(func() error {
		_, err := c.raw.Write(frame)
		return err
	})
}

// answerPing is called by the library, which has already checked the length of
// the payload. The answer replaces one that has not been sent yet, as the RFC
// allows. It returns false so that the library does not answer too.
func (c *conn) answerPing(_ context.Context, payload []byte) bool {
	select {
	case <-c.pongs:
	default:
	}
	c.pongs <- append([]byte(nil), payload...)
	return false
}

func (c *conn) writeText(data []byte) error {
	return c.inTime(func() error { return c.ws.Write(context.Background(), websocket.MessageText, data) })
}

// inTime gives write the limit WriteTimeout. It may stay behind, as the next write
// sets its own. The close frame of the library does not. That is harmless as long
// as PingInterval is shorter than WriteTimeout: the pings keep moving the limit,
// so it has never passed by then.
func (c *conn) inTime(write func() error) error {
	if err := c.raw.SetWriteDeadline(time.Now().Add(c.options.WriteTimeout)); err != nil {
		return err
	}
	return write()
}
