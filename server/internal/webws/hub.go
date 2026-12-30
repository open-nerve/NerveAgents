// Package webws keeps the web sockets of the pages: which sessions each of them
// watches, and what it is sent. It knows neither the database nor the machines; for
// that it has Deps.
//
// # How a connection ends
//
// Whatever the reason, the page asks who is signed in (GET /me). Only if the answer is
// 401 it shows the login. Otherwise it connects again, and fetches what it may have
// missed. The status does not decide that, not even StatusLoginEnded: signing in ends
// the previous login of the same browser, and with it the connections of its other
// tabs, although these have the cookie of the new login by then. And it can get lost: a
// page that is too slow to take it only sees 1006, like one whose network is gone, or
// one that is refused, as browsers do not tell more.
//
//	4401  the login has ended
//	1001  the server is stopping
//	1008  the page has sent something that is not in the protocol, or wants to watch too many sessions
//	1009  the page has sent a message that is too long
//	1013  the page is too slow, or may have missed something for another reason, or the server
//	      could not look for a session
package webws

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

// StatusLoginEnded tells the page that the login with which it has connected has ended.
// Its browser can have a new one, see above.
const StatusLoginEnded websocket.StatusCode = 4401

const maxWatched = 100 // sessions of one page

// Deps is what the hub needs of the rest of the server.
type Deps struct {
	// LoginValid reports whether the login with this id is still there.
	LoginValid func(ctx context.Context, webSessionID string) (bool, error)
	// Session locks the session and calls answer with how it is, and with its
	// machine. The lock is that of everybody who publishes something about the
	// session. If the session is gone, the error is session_not_found, and answer is
	// not called.
	Session func(ctx context.Context, sessionID string, answer func(push.Subscription)) error
	// Watch tells the machine whether somebody watches the session. The hub is locked
	// meanwhile, which keeps the calls in order: Watch may only put this in a queue,
	// and must not call the hub.
	Watch func(machineID, sessionID string, on bool)
}

// Options are the limits of the connections. Zero values stand for the defaults.
type Options struct {
	KeepaliveInterval time.Duration // 10 seconds
	WriteTimeout      time.Duration // for one message, 10 seconds
	CheckTimeout      time.Duration // for looking up a login, and for each subscription, 10 seconds
}

// Hub is the http.Handler for the web sockets of the pages, and a push.Publisher.
//
// Its methods never wait for a page or for the database, except for Close, and may be
// called while a session is locked.
type Hub struct {
	deps    Deps
	options Options

	mu       sync.Mutex // may be taken while a session is locked, but not the other way round
	conns    audience
	watched  map[string]*session // only those with an audience
	stopping bool                // no new connections
	idle     chan struct{}       // closed when stopping and without connections
}

type audience map[*conn]struct{}

// session is one that somebody watches.
type session struct {
	machineID string
	audience  audience
}

var _ push.Publisher = (*Hub)(nil)

// New returns a Hub without connections.
func New(d Deps, o Options) *Hub {
	o.KeepaliveInterval = cmp.Or(o.KeepaliveInterval, 10*time.Second)
	o.WriteTimeout = cmp.Or(o.WriteTimeout, 10*time.Second)
	o.CheckTimeout = cmp.Or(o.CheckTimeout, 10*time.Second)
	return &Hub{deps: d, options: o, conns: audience{}, watched: map[string]*session{}, idle: make(chan struct{})}
}

// ServeHTTP takes a connection and returns when it has ended. The request must have
// passed auth.RequireLogin and auth.RequireSameOriginForWebSocket.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c := newConn(h, auth.WebSessionID(r.Context()))
	if c.login == "" {
		refuse(w, r, errLoginEnded)
		return
	}
	view, ok := push.RequestedView(r.URL.RawQuery)
	if !ok {
		http.Error(w, "invalid timeline view", http.StatusBadRequest)
		return
	}
	c.view = view
	if !h.add(c) {
		refuse(w, r, errStopping)
		return
	}
	defer h.remove(c)
	c.run(w, r)
}

func (h *Hub) add(c *conn) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.stopping {
		return false
	}
	h.conns[c] = struct{}{}
	return true
}

func (h *Hub) remove(c *conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for id := range c.watching {
		h.leave(c, id)
	}
	delete(h.conns, c)
	if h.stopping && len(h.conns) == 0 {
		close(h.idle)
	}
}

// Publish puts the events in the queues of the pages that they are for. What was
// published before, or comes before in events, arrives before.
//
// The removal of a session or a machine also ends the subscriptions. So it must be
// published under the lock of the session, or once the machine is no longer there.
// sessions.Sweep needs neither: what it deletes has been marked as removed before, and
// nobody can subscribe to that any more.
func (h *Hub) Publish(events ...push.Event) {
	encoded := make([][]byte, len(events))
	var oldMachines map[int][]byte
	for i, e := range events {
		if (e.VisibleTo(push.Legacy) || e.VisibleTo(push.Timeline)) && h.anybody(e.SessionID) {
			encoded[i] = encode(e.Message)
			// Older pages reject a machine with new fields. Encode the two
			// representations once, before taking the lock.
			if p, ok := e.Message.(protocol.MachinePush); ok && p.Machine.ToolReaders != nil {
				if oldMachines == nil {
					oldMachines = map[int][]byte{}
				}
				p.Machine.ToolReaders = nil
				oldMachines[i] = encode(p)
			}
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for i, e := range events {
		if removed, ok := e.Message.(protocol.MachineRemovedPush); ok {
			h.forgetMachine(removed.MachineID)
		}
		if encoded[i] != nil {
			for c := range h.audience(e.SessionID) {
				if e.VisibleTo(c.view) {
					data := encoded[i]
					if c.view == push.Legacy && oldMachines[i] != nil {
						data = oldMachines[i]
					}
					c.put(data, false)
				}
			}
		}
		if removed, ok := e.Message.(protocol.SessionRemovedPush); ok {
			h.forget(removed.SessionID)
		}
	}
}

// PublishLive puts live content in the queues of the pages that watch the session. A
// page that has too much waiting already does not get it. As live content comes a
// longer way than the events, it can arrive after the record that completes it.
func (h *Hub) PublishLive(m *protocol.LivePush) {
	if !h.anybody(m.SessionID) {
		return
	}
	data := encode(m)
	if data == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.audience(m.SessionID) {
		c.put(data, true)
	}
}

// LiveWanted reports whether live content of this session may be passed on: somebody
// watches it, and it is a session of the machine that it comes from.
func (h *Hub) LiveWanted(machineID, sessionID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	found := h.watched[sessionID]
	return found != nil && found.machineID == machineID
}

// Watched returns the sessions of the machine that somebody watches.
func (h *Hub) Watched(machineID string) []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.ofMachine(machineID)
}

// Rewatch calls Watch once more for each session of the machine that somebody
// watches: a machine that has connected again knows nothing about that. With the
// answer of Watched, the last page could leave before the call, and the machine would
// go on for nobody.
func (h *Hub) Rewatch(machineID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, id := range h.ofMachine(machineID) {
		h.deps.Watch(machineID, id, true)
	}
}

// CloseWebSessions ends the connections of these logins, also those that are only
// being set up, and does not wait for that.
func (h *Hub) CloseWebSessions(ids []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.conns {
		if slices.Contains(ids, c.login) {
			c.end(errLoginEnded)
		}
	}
}

// DisconnectAll ends all connections, also those that are only being set up, and does not
// wait for that. The pages connect again, and fetch what they show.
func (h *Hub) DisconnectAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.conns {
		c.end(errOutOfDate)
	}
}

// Close ends all connections, refuses new ones, and waits until nothing is left of
// them. If ctx ends before that, it returns the error of ctx. The other methods can
// still be called afterwards.
func (h *Hub) Close(ctx context.Context) error {
	h.mu.Lock()
	if !h.stopping {
		h.stopping = true
		if len(h.conns) == 0 {
			close(h.idle)
		}
	}
	for c := range h.conns {
		c.end(errStopping)
	}
	h.mu.Unlock()

	select {
	case <-h.idle:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// watch makes c watch the session, and answers with it. The session must be locked,
// so that nothing about it is pushed between the two. The page fetches the records when
// it gets the answer. So the answer has a type of its own: any page can get a "session"
// at any time, also while its subscription still waits for the lock.
func (h *Hub) watch(c *conn, snapshot push.Subscription) {
	view, machineID := snapshot.Session, snapshot.MachineID
	var answer []byte
	if c.view == push.Timeline {
		answer = encode(protocol.SubscribedPushV2{Type: "subscribed", Session: view, View: 2, Epoch: snapshot.Epoch, Revision: snapshot.Revision})
	} else {
		answer = encode(protocol.SubscribedPush{Type: protocol.SubscribedPushTypeSubscribed, Session: view})
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if answer == nil {
		c.end(errUnavailable)
		return
	}
	found := h.watched[view.ID]
	if found == nil {
		found = &session{machineID: machineID, audience: audience{}}
		h.watched[view.ID] = found
	}
	if _, again := found.audience[c]; !again {
		found.audience[c] = struct{}{}
		c.watching[view.ID] = struct{}{}
		h.deps.Watch(machineID, view.ID, true) // for every page, so that the machine reports again what is going on
	}
	c.put(answer, false)
}

// mayWatch reports whether c can subscribe to one more session, or to this one again.
func (h *Hub) mayWatch(c *conn, sessionID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	_, again := c.watching[sessionID]
	return again || len(c.watching) < maxWatched
}

func (h *Hub) unwatch(c *conn, sessionID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.leave(c, sessionID)
}

// gone tells c that there is no such session.
func (h *Hub) gone(c *conn, sessionID string) {
	answer := encode(sessionRemoved(sessionID))
	h.mu.Lock()
	defer h.mu.Unlock()
	h.leave(c, sessionID)
	c.put(answer, false)
}

// The methods below need the lock of the hub.

// leave ends the subscription of c, if there is one.
func (h *Hub) leave(c *conn, sessionID string) {
	if _, ok := c.watching[sessionID]; !ok {
		return
	}
	delete(c.watching, sessionID)
	found := h.watched[sessionID]
	delete(found.audience, c)
	if len(found.audience) == 0 {
		delete(h.watched, sessionID)
		h.deps.Watch(found.machineID, sessionID, false)
	}
}

// forget ends all subscriptions to the session.
func (h *Hub) forget(sessionID string) {
	for c := range h.audience(sessionID) {
		h.leave(c, sessionID)
	}
}

// forgetMachine tells the pages that the sessions of the machine are gone, and ends
// the subscriptions to them.
func (h *Hub) forgetMachine(machineID string) {
	for _, id := range h.ofMachine(machineID) {
		removed := encode(sessionRemoved(id))
		for c := range h.audience(id) {
			c.put(removed, false)
		}
		h.forget(id)
	}
}

// audience returns the pages that watch the session, or all of them without one.
func (h *Hub) audience(sessionID string) audience {
	if sessionID == "" {
		return h.conns
	}
	if found := h.watched[sessionID]; found != nil {
		return found.audience
	}
	return nil
}

func (h *Hub) ofMachine(machineID string) (ids []string) {
	for id, watched := range h.watched {
		if watched.machineID == machineID {
			ids = append(ids, id)
		}
	}
	return ids
}

// anybody spares encoding what is for nobody. It takes the lock itself.
func (h *Hub) anybody(sessionID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.audience(sessionID)) > 0
}

func sessionRemoved(sessionID string) protocol.SessionRemovedPush {
	return protocol.SessionRemovedPush{Type: protocol.SessionRemovedPushTypeSessionRemoved, SessionID: sessionID}
}

// encode returns nil if that is not possible, which would be a fault of the program.
func encode(message any) []byte {
	data, err := protocol.Marshal(message)
	if err != nil {
		slog.Error("a message for the pages cannot be encoded", "error", err) // names only types
		return nil
	}
	return data
}

// Why a connection ends.
var (
	errLoginEnded  = &ending{StatusLoginEnded, "the login has ended"}
	errStopping    = &ending{websocket.StatusGoingAway, "the server is stopping"}
	errTooMany     = &ending{websocket.StatusPolicyViolation, "the page wants to watch too many sessions"}
	errTooLong     = &ending{websocket.StatusMessageTooBig, "the page has sent a message that is too long"}
	errTooSlow     = &ending{websocket.StatusTryAgainLater, "the page is too slow"}
	errUnavailable = &ending{websocket.StatusTryAgainLater, "the server could not look for a session"}
	errOutOfDate   = &ending{websocket.StatusTryAgainLater, "the page may have missed something"}
	errOver        = errors.New("over")
)

// ending is a reason that the page is told.
type ending struct {
	status websocket.StatusCode
	reason string // for the log
}

func (e *ending) Error() string { return e.reason }
