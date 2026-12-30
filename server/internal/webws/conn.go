package webws

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

const (
	maxMessage = 16 << 10 // of a page, in bytes

	// What may wait to be sent on a connection. The records of a machine come in
	// batches of up to 500, and all events of a batch at once, faster than anybody can
	// write them. So the number has to be several times that, or a page would count as
	// slow however fast it is.
	maxQueued      = 2048
	maxQueuedBytes = 16 << 20

	// lastWord is how long a message that is on its way, and the status for the page,
	// can delay the end of a connection.
	lastWord = 100 * time.Millisecond
)

// conn is one connection. The goroutine of its request reads and subscribes, and
// another one writes.
type conn struct {
	hub     *Hub
	options Options
	id      string // for the log
	login   string
	view    push.View

	ctx     context.Context // ends with the connection; the cause is the reason
	cancel  context.CancelCauseFunc
	raw     net.Conn
	ws      *websocket.Conn
	written chan struct{} // closed when nothing more is written

	queue  chan []byte  // encoded, and not written yet; only put fills it
	queued atomic.Int64 // the bytes in it

	watching map[string]struct{} // the sessions; guarded by Hub.mu
}

func newConn(h *Hub, login string) *conn {
	ctx, cancel := context.WithCancelCause(context.Background())
	return &conn{
		hub: h, options: h.options, id: ids.New(), login: login, ctx: ctx, cancel: cancel,
		written: make(chan struct{}), queue: make(chan []byte, maxQueued), watching: map[string]struct{}{},
	}
}

// end closes the connection, without waiting for anything. Only the first reason
// counts. It may be called at any time.
func (c *conn) end(reason error) { c.cancel(reason) }

func (c *conn) ended() bool { return c.ctx.Err() != nil }

// put adds a message to the queue, or ends the connection if there is no room. Live
// content may only use one half, and is left out otherwise. The hub must be locked, so
// nobody else fills the queue meanwhile.
func (c *conn) put(data []byte, live bool) {
	count, size := len(c.queue)+1, c.queued.Load()+int64(len(data))
	switch {
	case c.ended():
	case live && (count > maxQueued/2 || size > maxQueuedBytes/2):
	case count > maxQueued || size > maxQueuedBytes:
		c.end(errTooSlow)
	default:
		c.queued.Add(int64(len(data)))
		c.queue <- data
	}
}

// run returns when the connection has ended and nothing of it is left. The hub must
// know c already.
func (c *conn) run(w http.ResponseWriter, r *http.Request) {
	defer c.end(errOver)
	if err := c.checkLogin(); err != nil {
		refuse(w, r, err)
		return
	}
	ws, err := websocket.Accept(takeover{w, c}, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // the origin has been checked, against the public URL
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		return // and the page has been told why
	}
	c.ws = ws
	context.AfterFunc(c.ctx, c.cut)
	go c.write()
	c.end(c.read())
	<-c.written
	_ = c.ws.CloseNow() // gives back what the library holds
	slog.Info("the connection of a page has ended", "connection", c.id, "login", c.login,
		"reason", logsafe.Error(context.Cause(c.ctx)))
}

// checkLogin looks the login up once more. It may have ended after the request was let
// through, but before the hub knew the connection, so that CloseWebSessions did not
// find it.
func (c *conn) checkLogin() error {
	ctx, cancel := context.WithTimeout(c.ctx, c.options.CheckTimeout)
	defer cancel()
	valid, err := c.hub.deps.LoginValid(ctx, c.login)
	switch {
	case c.ended():
		return context.Cause(c.ctx)
	case err != nil:
		return err
	case !valid:
		return errLoginEnded
	}
	return nil
}

// refuse answers a request that does not become a connection.
func refuse(w http.ResponseWriter, r *http.Request, reason error) {
	switch {
	case errors.Is(reason, errStopping), errors.Is(reason, errOutOfDate): // which is no fault
		http.Error(w, reason.Error(), http.StatusServiceUnavailable)
	case errors.Is(reason, errLoginEnded):
		httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeUnauthorized, "sign in first"))
	default:
		httpx.WriteError(w, r, reason)
	}
}

// cut closes the network connection once the writer is done, for which it does not get
// long. The library could close it too, but would wait for the other end.
func (c *conn) cut() {
	select {
	case <-c.written:
	case <-time.After(lastWord):
	}
	_ = c.raw.Close()
}

// read does what the page asks for, one after the other, and returns why it ends.
func (c *conn) read() error {
	for !c.ended() {
		data, err := c.receive()
		if err != nil {
			return err
		}
		if err := c.handle(data); err != nil {
			return err
		}
	}
	return errOver
}

func (c *conn) receive() ([]byte, error) {
	// With a context that can end, the library would close the connection by itself.
	kind, r, err := c.ws.Reader(context.Background())
	if err != nil {
		return nil, closedByPage(err)
	}
	data, err := io.ReadAll(io.LimitReader(r, maxMessage+1))
	switch {
	case err != nil:
		return nil, closedByPage(err)
	case len(data) > maxMessage:
		return nil, errTooLong
	case kind != websocket.MessageText:
		return nil, notValid("binary")
	}
	return data, nil
}

func (c *conn) handle(data []byte) error {
	if err := protocol.Validate("WebToCenter", data); err != nil {
		return notValid(err.Error())
	}
	var m struct { // all of them
		Type      string `json:"type"`
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(data, &m); err != nil {
		return notValid(fmt.Sprintf("%T", err))
	}
	if m.Type == string(protocol.UnsubscribeTypeUnsubscribe) {
		c.hub.unwatch(c, m.SessionID)
		return nil
	}
	return c.subscribe(m.SessionID)
}

// subscribe has the page watch the session. An error ends the connection.
func (c *conn) subscribe(sessionID string) error {
	if !c.hub.mayWatch(c, sessionID) {
		return errTooMany
	}
	ctx, cancel := context.WithTimeout(c.ctx, c.options.CheckTimeout)
	defer cancel()
	err := c.hub.deps.Session(ctx, sessionID, func(snapshot push.Subscription) {
		c.hub.watch(c, snapshot)
	})
	var refused *apierr.Error
	switch {
	case err == nil:
		return nil
	case errors.As(err, &refused) && refused.Code == protocol.ErrorCodeSessionNotFound:
		c.hub.gone(c, sessionID)
		return nil
	case !c.ended(): // otherwise the error only comes from that
		slog.Error("cannot look for a session that a page wants to watch", "connection", c.id, "error", logsafe.Error(err))
	}
	return errUnavailable
}

// The page cannot see pings, so this tells it that the server is still there.
var keepalive = []byte(`{"type":"keepalive"}`)

// write does all the writing, until the connection ends. The last word is the status.
func (c *conn) write() {
	defer close(c.written)
	alive := time.NewTicker(c.options.KeepaliveInterval)
	defer alive.Stop()
	for {
		var data []byte
		select {
		case <-c.ctx.Done():
		case data = <-c.queue:
			c.queued.Add(-int64(len(data)))
		case <-alive.C:
			data = keepalive
		}
		if c.ended() { // which counts more than whatever else was ready
			c.writeStatus()
			return
		}
		if err := c.writeText(data); err != nil {
			c.end(fmt.Errorf("cannot write to the page: %w", err))
			return
		}
	}
}

// writeText has a limit, as nobody else notices when a page is gone without a word.
func (c *conn) writeText(data []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), c.options.WriteTimeout)
	defer cancel()
	return c.ws.Write(ctx, websocket.MessageText, data)
}

// writeStatus writes a close frame, by RFC 6455 section 5.5.1. The library would wait
// for the answer to it.
func (c *conn) writeStatus() {
	var told *ending
	if errors.As(context.Cause(c.ctx), &told) {
		_, _ = c.raw.Write([]byte{0x88, 2, byte(told.status >> 8), byte(told.status)}) //nolint:gosec // two bytes are enough for every status
	}
}

func notValid(reason string) error {
	return &ending{websocket.StatusPolicyViolation, "the page has sent something that is not valid: " + reason}
}

// closedByPage replaces the error of a page that has closed the connection itself: it
// quotes the reason, a text of the page.
func closedByPage(err error) error {
	if status := websocket.CloseStatus(err); status != -1 {
		return fmt.Errorf("closed by the page with status %d", status)
	}
	return err
}

// takeover hands the network connection of a request to the library, and keeps hold
// of it.
type takeover struct {
	http.ResponseWriter
	c *conn
}

func (t takeover) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	raw, buffered, err := http.NewResponseController(t.ResponseWriter).Hijack()
	t.c.raw = raw
	return raw, buffered, err
}
