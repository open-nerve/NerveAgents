package edgegw

import (
	"context"
	"encoding/binary"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// conn is one connection. The goroutine of its request does the handshake and
// calls the callbacks. Once the machine is accepted, one goroutine reads, one
// writes, and one looks for signs of life, so that none of them waits for a
// callback.
type conn struct {
	gateway     *Gateway
	options     Options
	id          string // for the log
	machine     *machine
	edgeVersion string                          // from the accepted hello, fixed before takeTurn
	readers     []protocol.ToolReaderCapability // guarded by Gateway.mu, only for this connection

	ctx    context.Context // ends with the connection; the cause is the reason
	cancel context.CancelCauseFunc
	raw    net.Conn
	ws     *websocket.Conn
	others sync.WaitGroup // the goroutines besides that of the request

	waiters  map[protocol.ToolIdentifier]*Detail // guarded by Gateway.mu
	details  chan detailWrite
	incoming chan protocol.EdgeToCenter // read, and not handled yet
	queue    chan []byte                // encoded, and not written yet; made once the machine is accepted
	pongs    chan []byte                // the answer to the latest ping of the machine
	turn     chan struct{}              // closed when it is the turn of this connection
	readOver chan struct{}              // closed when nothing more can be read

	began   time.Time
	heard   atomic.Int64 // the latest sign of life, as the time since began
	writing sync.Mutex   // held while a message is being written, for which the clock of heard stands still
}

func newConn(g *Gateway) *conn {
	ctx, cancel := context.WithCancelCause(context.Background())
	return &conn{
		gateway: g, options: g.options, id: ids.New(), ctx: ctx, cancel: cancel,
		waiters: make(map[protocol.ToolIdentifier]*Detail), details: make(chan detailWrite, detailQueue),
		incoming: make(chan protocol.EdgeToCenter), pongs: make(chan []byte, 1), turn: make(chan struct{}),
		readOver: make(chan struct{}), began: time.Now(),
	}
}

// end closes the connection, without waiting for anything. Only the first reason
// counts. It may be called at any time, also for no connection.
func (c *conn) end(reason error) {
	if c != nil {
		c.cancel(reason)
	}
}

func (c *conn) ended() bool { return c.ctx.Err() != nil }

// run returns when the connection has ended and nothing of it is left.
func (c *conn) run(w http.ResponseWriter, r *http.Request) {
	defer c.end(errOver)
	if err := c.accept(w, r); err != nil {
		return // and the client has been told why
	}
	defer func() {
		c.end(errOver)
		c.others.Wait()
		_ = c.ws.CloseNow() // gives back what the library holds
	}()
	hello := c.receiveHello()
	if hello == nil || !c.check(hello) {
		return
	}

	c.edgeVersion = strings.Clone(names.Fit(hello.EdgeVersion))
	c.machine = c.gateway.machine(hello.MachineID)
	slog.Info("a machine has connected", "machine", c.machine.id, "connection", c.id)
	defer func() {
		slog.Info("a machine has disconnected", "machine", c.machine.id, "connection", c.id,
			"reason", logsafe.Error(context.Cause(c.ctx)))
	}()
	c.others.Go(c.read)
	c.others.Go(c.write)
	c.others.Go(c.watch)
	if c.gateway.takeTurn(c) {
		defer c.gateway.endTurn(c)
		c.serve()
	}
}

func (c *conn) accept(w http.ResponseWriter, r *http.Request) error {
	ws, err := websocket.Accept(takeover{w, c}, r, &websocket.AcceptOptions{
		// The origin protects the cookies of browsers. Edge programs have none:
		// they prove who they are with the hello.
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
		OnPingReceived:     c.answerPing,
	})
	if err != nil {
		return err
	}
	c.ws = ws
	// The library could close the connection too, but would wait for the other
	// end, or for a Close of its own that is still waiting.
	context.AfterFunc(c.ctx, func() {
		if errors.Is(context.Cause(c.ctx), errReplaced) {
			c.awaitFarewell()
		}
		_ = c.raw.Close()
	})
	return nil
}

// receiveHello returns nil if anything but a valid hello arrives, or nothing in
// time. That is not answered, whatever it is.
func (c *conn) receiveHello() *protocol.Hello {
	inTime := time.AfterFunc(c.options.HelloTimeout, func() { c.end(errNoHello) })
	defer inTime.Stop()
	c.ws.SetReadLimit(maxHello)
	kind, data, err := c.ws.Read(context.Background())
	if err == nil && kind != websocket.MessageText {
		err = errors.New("binary")
	}
	if err == nil {
		// Only against this one definition, as it can be from anybody.
		var hello protocol.Hello
		if hello, err = protocol.Decode[protocol.Hello]("Hello", data); err == nil {
			return &hello
		}
	}
	c.end(closedByPeer(err))
	c.refuse(&c.gateway.refused, "", context.Cause(c.ctx))
	return nil
}

// refuse logs why a connection is not accepted. As anybody can connect, all of
// them share the limit.
func (c *conn) refuse(limit *logsafe.Limit, machineID string, reason error) {
	if !ids.Valid(machineID) {
		machineID = "unknown" // it could be any text
	}
	if skipped, ok := limit.Allow(); ok {
		slog.Warn("a machine cannot connect", "machine", machineID, "connection", c.id,
			"reason", logsafe.Error(reason), "not_logged", skipped)
	}
}

// check has the hello checked, and answers it. It returns false if the machine
// is not accepted.
func (c *conn) check(hello *protocol.Hello) bool {
	ctx, cancel := context.WithTimeout(c.ctx, c.options.HelloTimeout)
	defer cancel()
	var rejected *protocol.HelloRejected
	err := c.gateway.call(func() (err error) {
		rejected, err = c.gateway.handler.Hello(ctx, hello)
		return err
	})
	if err == nil && c.ended() {
		err = context.Cause(c.ctx)
	}
	if err != nil {
		// Never answered: a rejection would stop the edge program for ever.
		c.refuse(&c.gateway.unchecked, hello.MachineID, fmt.Errorf("the hello cannot be checked: %w", err))
		return false
	}
	if rejected != nil {
		c.refuse(&c.gateway.refused, hello.MachineID, c.reject(rejected))
		return false
	}
	accepted, err := protocol.EncodeCenterToEdge(&protocol.HelloOK{
		Type: protocol.HelloOKTypeHelloOK, ServerVersion: c.options.ServerVersion,
	})
	if err != nil {
		c.refuse(&c.gateway.unchecked, hello.MachineID, fmt.Errorf("encode the answer: %w", err))
		return false
	}
	c.queue = make(chan []byte, queueCapacity) // not before, as it is large and strangers connect too
	c.queue <- accepted                        // the first message in it, as Send does not know the connection yet
	return true
}

// reject sends the rejection and returns what to log.
func (c *conn) reject(rejected *protocol.HelloRejected) error {
	answer, err := protocol.EncodeCenterToEdge(rejected)
	if err != nil {
		return fmt.Errorf("encode the rejection: %w", err)
	}
	if err := c.writeText(answer); err != nil {
		return fmt.Errorf("send the rejection: %w", err)
	}
	// Waits a few seconds until the machine closes its side too. If the
	// connection were cut while something of the machine is unread, the answer
	// could be lost.
	_ = c.ws.Close(websocket.StatusPolicyViolation, string(rejected.Reason))
	return fmt.Errorf("rejected: %s", rejected.Reason)
}

// serve calls the callbacks, from Connected to Disconnected. It must be the turn
// of the connection.
func (c *conn) serve() {
	if c.ended() {
		return
	}
	g, id := c.gateway, c.machine.id
	if err := g.call(func() error { return g.handler.Connected(c.ctx, id) }); err != nil {
		c.fail("cannot begin to work with a machine", err)
	}
	g.setOnline(c)
	seen := time.NewTicker(c.options.SeenInterval)
	defer seen.Stop()
	paused := make(map[string]bool)
	ctx := context.WithValue(c.ctx, connectionKey{}, c.id)
	for !c.ended() {
		select {
		case <-c.ctx.Done():
		case m := <-c.incoming:
			if reply, ok := m.(*protocol.ToolDetailResult); ok {
				c.detailResult(reply)
				continue
			}
			batch, records := m.(*protocol.Records)
			if records && paused[batch.SessionID] {
				continue
			}
			err := g.call(func() error { return g.handler.Handle(ctx, id, m) })
			if records && errors.Is(err, ErrRecordsPaused) {
				paused[batch.SessionID] = true
				continue
			}
			if err != nil {
				c.fail("cannot handle a message of a machine", err, "message", fmt.Sprintf("%T", m))
			}
		case <-seen.C:
			_ = g.call(func() error { g.handler.Seen(id); return nil })
		}
	}
	_ = g.call(func() error { g.handler.Disconnected(id); return nil })
}

// fail ends the connection because of a callback. An error that comes from the
// end of the connection is not worth a line.
func (c *conn) fail(what string, err error, about ...any) {
	if !c.ended() {
		slog.Error(what, append(about, "machine", c.machine.id, "connection", c.id, "error", logsafe.Error(err))...)
	}
	c.end(errCallback)
}

// read hands over one message after the other, until the connection ends.
func (c *conn) read() {
	defer close(c.readOver)
	c.ws.SetReadLimit(maxMessage + 1)
	for {
		var m protocol.EdgeToCenter
		err := guarded(func() (err error) {
			m, err = c.receive()
			return err
		})
		if err != nil {
			c.end(closedByPeer(err))
			return
		}
		if m == nil {
			continue
		}
		select {
		case c.incoming <- m:
		case <-c.ctx.Done(): // but reads on until it is closed, see awaitFarewell
		}
	}
}

// receive reads a message, and returns nil for one that is ignored. Any error
// means that the connection is over.
func (c *conn) receive() (protocol.EdgeToCenter, error) {
	// With a context that can end, the library would close the connection by
	// itself. That is done in one place, see accept.
	kind, r, err := c.ws.Reader(context.Background())
	if err != nil {
		return nil, err
	}
	if kind != websocket.MessageText {
		return nil, errors.New("binary machine message")
	}
	data, err := io.ReadAll(io.LimitReader(r, maxMessage+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxMessage {
		return nil, errors.New("machine message is too long")
	}
	c.hear()
	size := int64(len(data))
	name := kindOf(data)
	if name == "unknown" {
		return nil, errors.New("unidentified machine message")
	}
	// Duplicate keys could name two recipients. Never interpret the last
	// one as a valid route, even to report a failure.
	if name == "tool_detail_result" && !jsontext.Value(data).IsValid() {
		c.ignore(data, size, "ambiguous detail result")
		return nil, nil
	}
	m, err := protocol.DecodeEdgeToCenter(data)
	if err != nil {
		if name == "records" {
			return nil, errors.New("invalid records message")
		}
		if name == "tool_detail_result" {
			c.ignore(data, size, "invalid detail result")
			return failedDetail(data), nil
		}
		c.ignore(data, size, err.Error())
		return nil, nil
	}
	if _, again := m.(*protocol.Hello); again {
		c.ignore(data, size, "hello after the handshake")
		return nil, nil
	}
	return m, nil
}

func (c *conn) ignore(data []byte, size int64, reason string) {
	if skipped, ok := c.machine.ignored.Allow(); ok {
		slog.Warn("a message of a machine is ignored", "machine", c.machine.id, "connection", c.id,
			"kind", kindOf(data), "size", size, "reason", reason, "not_logged", skipped)
	}
}

// write does all the writing once the machine is accepted.
//
// Pings wait behind a message, and a slow machine has nothing to answer until a
// long one is through. So the time that a message takes does not count as
// silence; it has a limit of its own. The silence before it still counts:
// otherwise a dead machine would stay online as long as something is sent to it.
//
// At the end it tells a machine that has been replaced.
func (c *conn) write() {
	ping := time.NewTicker(c.options.PingInterval)
	defer ping.Stop()
	// Once a detail is ready, drain higher-priority traffic before starting
	// it. Do not even encode a queued request until it can be sent.
	var pending *detailWrite
	for !c.ended() {
		var err error
		var data []byte
		if pending == nil {
			select {
			case <-c.ctx.Done():
			case data = <-c.queue:
			case <-ping.C:
				err = c.writeControl(opPing, nil)
			case payload := <-c.pongs:
				err = c.writeControl(opPong, payload)
			case detail := <-c.details:
				pending = &detail
			}
		} else {
			select {
			case <-c.ctx.Done():
			case data = <-c.queue:
			case <-ping.C:
				err = c.writeControl(opPing, nil)
			case payload := <-c.pongs:
				err = c.writeControl(opPong, payload)
			default:
				data = pending.frame(c)
				pending = nil
			}
		}
		if len(data) > 0 {
			c.writing.Lock()
			start := time.Now()
			err = c.writeText(data)
			c.pause(time.Since(start))
			c.writing.Unlock()
		}
		if err != nil {
			c.end(fmt.Errorf("cannot write to the machine: %w", err))
			return
		}
	}
	// Not after a failed write: the machine would take it for the rest of that message.
	if errors.Is(context.Cause(c.ctx), errReplaced) {
		_ = c.writeControl(opClose, binary.BigEndian.AppendUint16(nil, uint16(StatusReplaced)))
	}
}

// awaitFarewell returns once the machine knows that it is replaced, which it shows by
// closing its side, but no later than after farewellTimeout. The new connection does
// not wait for that. Until then the old one is read: closing it with something unread
// would reset it, and a machine that is sending would not find out why.
func (c *conn) awaitFarewell() {
	select {
	case <-c.readOver:
	case <-time.After(farewellTimeout):
	}
}

// watch ends the connection when there has been no sign of life for too long.
func (c *conn) watch() {
	timer := time.NewTimer(c.options.PongTimeout)
	defer timer.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-timer.C:
			c.writing.Lock() // at the end of a message heard is moved
			silence := time.Since(c.began) - time.Duration(c.heard.Load())
			c.writing.Unlock()
			if silence >= c.options.PongTimeout {
				c.end(errSilent)
				return
			}
			timer.Reset(c.options.PongTimeout - silence)
		}
	}
}

// hear notes a sign of life.
func (c *conn) hear() { c.heard.Store(int64(time.Since(c.began))) }

// pause takes the time d, which ends now, out of the silence: it moves the latest
// sign of life forward, but not beyond now, as it can have come during that time.
func (c *conn) pause(d time.Duration) {
	for {
		heard := c.heard.Load()
		if c.heard.CompareAndSwap(heard, min(heard+int64(d), int64(time.Since(c.began)))) {
			return
		}
	}
}

// closedByPeer replaces the error of a machine that has closed the connection
// itself: it quotes the reason, a text of the machine.
func closedByPeer(err error) error {
	if status := websocket.CloseStatus(err); status != -1 {
		return fmt.Errorf("closed by the machine with status %d", status)
	}
	return err
}
