// Package edgegw keeps the connections of the edge programs: handshake,
// heartbeat, sending, receiving, limits and the end. It knows neither the
// database nor what the messages mean; for that it has a Handler.
package edgegw

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime/debug"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// The largest messages, in bytes.
const (
	maxHello   = 16 << 10
	maxMessage = 4 << 20

	queueCapacity = 1024 // messages that wait to be sent on a connection
)

// StatusReplaced tells an edge program that another one has connected as the same
// machine. It then stays away for a while: otherwise two programs with one credential
// would replace each other without end.
const StatusReplaced websocket.StatusCode = 4001

const farewellTimeout = time.Second // for telling it

// ErrOffline means that the machine has no connection that takes a message.
var ErrOffline = errors.New("the machine is not connected")

// ErrRecordsPaused is a Handle result. Leave this session queued until
// reconnection. Other sessions and command replies can still progress.
var ErrRecordsPaused = errors.New("session sync is paused")

// Why a connection ends.
var (
	errReplaced     = errors.New("replaced by a new connection of the machine")
	errDisconnected = errors.New("disconnected by the server")
	errStopping     = errors.New("the server is stopping")
	errQueueFull    = errors.New("too many messages wait to be sent")
	errNoHello      = errors.New("no hello in time")
	errSilent       = errors.New("no sign of life from the machine")
	errCallback     = errors.New("the server cannot go on with this connection")
	errOver         = errors.New("over")

	errPanicked = errors.New("panicked")
)

// Handler is what the server does on the connections.
//
// Except for Hello, the callbacks for one machine never overlap, whichever of
// its connections they are about, so each of them holds up the next. Every
// Connected is followed by one Disconnected, also if it has failed, before the
// next Connected. Different machines do not wait for each other.
//
// Meanwhile only one message is read ahead. If callbacks take longer than
// PongTimeout while one is waiting, no sign of life can be noticed, and the
// connection is closed.
//
// Callbacks may call Send, Online and Disconnect, also for their own machine, but
// not Close, which waits for them. One that panics counts as failed.
type Handler interface {
	// Hello checks who is connecting. A rejection is sent to the machine, which
	// takes it for final. After an error the connection is closed without an
	// answer, so that the machine tries again. ctx has the limit HelloTimeout.
	Hello(ctx context.Context, h *protocol.Hello) (*protocol.HelloRejected, error)
	// Connected is called once the machine has a new connection, for which Send
	// works already. The machine is online when it has returned; if it returns an
	// error, the connection is closed. ctx ends with the connection.
	Connected(ctx context.Context, machineID string) error
	// Handle is called for each message, in the order of arrival. If it returns
	// an error other than ErrRecordsPaused, the connection is closed. ctx ends with the connection.
	Handle(ctx context.Context, machineID string, m protocol.EdgeToCenter) error
	// Disconnected is called once the connection has ended. If a new one waits,
	// the machine stays online meanwhile, though Send returns ErrOffline.
	Disconnected(machineID string)
	// PresenceChanged is called after what Online answers has changed.
	PresenceChanged(machineID string)
	// Seen is called every SeenInterval while the machine is online.
	Seen(machineID string)
}

// Options are the limits of the connections. Zero values stand for the defaults.
type Options struct {
	PingInterval time.Duration // 10 seconds
	PongTimeout  time.Duration // without a sign of life, not counting the time that messages take to be written, 30 seconds
	HelloTimeout time.Duration // for the hello to arrive, then again for checking it, 10 seconds
	SeenInterval time.Duration // 1 minute
	WriteTimeout time.Duration // for one message, 30 seconds

	ServerVersion string // what machines are told
}

// Gateway is the http.Handler for the connections of the edge programs.
type Gateway struct {
	handler   Handler
	options   Options
	refused   logsafe.Limit // for connections that are not accepted, which anybody can cause
	unchecked logsafe.Limit // for those that the server failed to check, which must not get lost among them

	mu       sync.Mutex // never held during a callback
	machines map[string]*machine
	conns    map[*conn]struct{} // everything that Close has to end
	stopping bool               // no new connections
	stopped  bool               // Close has returned: no more callbacks
	idle     chan struct{}      // closed when stopping and without connections
}

// machine is what the gateway knows of a machine. It stays when the connection
// ends, which costs little: there are only as many as have ever been accepted.
type machine struct {
	id      string
	ignored logsafe.Limit

	// Guarded by Gateway.mu.
	online         bool
	refreshReaders bool  // immediate handover, the page must forget the previous capabilities
	active         *conn // whose turn it is: only its goroutine calls the callbacks
	next           *conn // the newest one, which waits for the turn
}

// New returns a Gateway that calls h.
func New(h Handler, o Options) *Gateway {
	o.PingInterval = cmp.Or(o.PingInterval, 10*time.Second)
	o.PongTimeout = cmp.Or(o.PongTimeout, 30*time.Second)
	o.HelloTimeout = cmp.Or(o.HelloTimeout, 10*time.Second)
	o.SeenInterval = cmp.Or(o.SeenInterval, time.Minute)
	o.WriteTimeout = cmp.Or(o.WriteTimeout, 30*time.Second)
	o.ServerVersion = cmp.Or(o.ServerVersion, "unknown") // the protocol allows no empty one
	return &Gateway{
		handler: h, options: o,
		machines: map[string]*machine{}, conns: map[*conn]struct{}{}, idle: make(chan struct{}),
	}
}

// ServeHTTP takes a connection and returns when it has ended.
func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c := newConn(g)
	if !g.add(c) {
		http.Error(w, errStopping.Error(), http.StatusServiceUnavailable)
		return
	}
	defer g.remove(c)
	c.run(w, r)
}

func (g *Gateway) add(c *conn) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.stopping {
		return false
	}
	g.conns[c] = struct{}{}
	return true
}

func (g *Gateway) remove(c *conn) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.conns, c)
	if g.stopping && len(g.conns) == 0 {
		close(g.idle)
	}
}

// Send puts m in the queue of the machine and returns at once. That it returns no
// error does not mean that m arrives. It returns ErrOffline if the machine has no
// connection, or its queue is full, which ends the connection. Any other error
// means that a machine would not accept m; the connection stays.
func (g *Gateway) Send(machineID string, m protocol.CenterToEdge) error {
	return g.send(machineID, m, "")
}

type connectionKey struct{}

// Reply uses only the connection from the Handle callback. A new connection
// of the same machine must begin with its own handshake and replay.
func (g *Gateway) Reply(ctx context.Context, machineID string, m protocol.CenterToEdge) error {
	id, _ := ctx.Value(connectionKey{}).(string)
	if id == "" {
		return ErrOffline
	}
	return g.send(machineID, m, id)
}

func (g *Gateway) send(machineID string, m protocol.CenterToEdge, connectionID string) error {
	data, err := protocol.EncodeCenterToEdge(m)
	if err != nil {
		return fmt.Errorf("encode a message for a machine: %T: %w", m, err)
	}
	if len(data) > maxMessage {
		return fmt.Errorf("a message for a machine is too long: %T of %d bytes", m, len(data))
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.machines[machineID]
	if found == nil || found.active == nil || found.active.ended() || (connectionID != "" && found.active.id != connectionID) {
		return ErrOffline
	}
	select {
	case found.active.queue <- data:
		return nil
	default:
		found.active.end(errQueueFull)
		return ErrOffline
	}
}

// Online reports whether the machine is connected. It stays true from one
// connection to the next that replaces it, and after a connection has broken
// until Disconnected has returned.
func (g *Gateway) Online(machineID string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.machines[machineID]
	return found != nil && found.online
}

// Disconnect ends the connections of the machine, and does not wait for that: a
// callback may still be running. It cannot know of a connection whose Hello has
// not returned yet; so if the machine may not connect any more, Connected has to
// look again.
func (g *Gateway) Disconnect(machineID string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if found := g.machines[machineID]; found != nil {
		found.active.end(errDisconnected)
		found.next.end(errDisconnected)
	}
}

// DisconnectAll is Disconnect for all machines. They connect again by themselves.
func (g *Gateway) DisconnectAll() {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, m := range g.machines {
		m.active.end(errDisconnected)
		m.next.end(errDisconnected)
	}
}

// End ends all connections and refuses new ones, and does not wait for that. What fails
// in a callback from then on does not count as a fault.
func (g *Gateway) End() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.stopping {
		g.stopping = true
		if len(g.conns) == 0 {
			close(g.idle)
		}
	}
	for c := range g.conns {
		c.end(errStopping)
	}
}

// Close is End, and waits until the callbacks have returned. If ctx ends before that,
// it returns the error of ctx; callbacks that are still running then are left alone, but
// none begins any more.
func (g *Gateway) Close(ctx context.Context) error {
	g.End()
	select {
	case <-g.idle:
	case <-ctx.Done():
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.stopped = true
	if len(g.conns) > 0 {
		return ctx.Err()
	}
	return nil
}

// machine returns the entry of the machine, which from then on exists.
func (g *Gateway) machine(id string) *machine {
	g.mu.Lock()
	defer g.mu.Unlock()
	found := g.machines[id]
	if found == nil {
		found = &machine{id: id}
		g.machines[id] = found
	}
	return found
}

// takeTurn makes c the connection of its machine: it ends the one that is there,
// and waits until its callbacks are over. It returns false if c has ended before
// that. After true, endTurn has to be called.
func (g *Gateway) takeTurn(c *conn) bool {
	g.mu.Lock()
	m := c.machine
	if m.active == nil {
		m.active = c
		g.mu.Unlock()
		return true
	}
	m.active.end(errReplaced)
	m.next.end(errReplaced)
	m.next = c
	g.mu.Unlock()

	select {
	case <-c.turn:
	case <-c.ctx.Done():
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if m.next == c {
		m.next = nil
	}
	return m.active == c // both can have happened
}

// endTurn lets the next connection of the machine go on. Only without one is the
// machine offline.
func (g *Gateway) endTurn(c *conn) {
	m := c.machine
	for {
		g.mu.Lock()
		next, wasOnline := m.next, m.online
		switch {
		case next != nil:
			m.refreshReaders = m.refreshReaders || len(c.readers) > 0
			m.active, m.next = next, nil
			close(next.turn)
		case wasOnline:
			m.online, m.refreshReaders = false, false
		default:
			m.active = nil
		}
		g.mu.Unlock()
		if next != nil || !wasOnline {
			return
		}
		// Still in turn, so a new connection waits until this has returned.
		_ = g.call(func() error { g.handler.PresenceChanged(m.id); return nil })
	}
}

// setOnline must be called by the connection whose turn it is.
func (g *Gateway) setOnline(c *conn) {
	g.mu.Lock()
	changed := (!c.machine.online || c.machine.refreshReaders) && !c.ended()
	if changed {
		c.machine.online, c.machine.refreshReaders = true, false
	}
	g.mu.Unlock()
	if changed {
		_ = g.call(func() error { g.handler.PresenceChanged(c.machine.id); return nil })
	}
}

// call runs a callback. All of them go through here, as none may begin once Close
// has returned.
func (g *Gateway) call(callback func() error) error {
	g.mu.Lock()
	stopped := g.stopped
	g.mu.Unlock()
	if stopped {
		return errStopping
	}
	return guarded(callback)
}

// guarded turns a panic of fn into an error, so that it ends no more than the
// connection. Otherwise a panic while reading would end the server, and after one
// in Handle there would be no Disconnected.
func guarded(fn func() error) (err error) {
	defer func() {
		if value := recover(); value != nil {
			slog.Error("the work for a machine panicked", "fault", logsafe.Panic(value), "stack", string(debug.Stack()))
			err = errPanicked
		}
	}()
	return fn()
}
