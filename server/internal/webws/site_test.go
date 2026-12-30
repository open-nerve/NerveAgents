package webws_test

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
	"github.com/open-nerve/nerveagents/server/internal/webws"
)

const (
	timeout = 20 * time.Second // ends a test that would otherwise hang

	m1, m2 = "m1", "m2"       // machines
	secret = "a secret title" // of every session
)

var errDatabase = errors.New("the database is down")

// site is a server with nothing but a hub. The sessions are kept here, with a real
// lock each.
type site struct {
	t       *testing.T
	hub     *webws.Hub
	log     *testutil.Log
	url     string
	slowURL string               // for pages that are at the other end of network
	network testutil.HeldNetwork // set Free before the first page

	mu       sync.Mutex
	sessions map[string]*session
	watches  []watch
	ended    map[string]bool // logins
	checking func()          // called before the answer whether a login is valid
	fault    error           // of the database
}

type session struct {
	machine  string
	lock     chan struct{} // full while somebody has it
	gone     bool          // guarded by lock, as the rest
	version  int           // counts the approvals that were pushed
	answered func()        // called after the hub has answered, while the session is still locked
}

// watch is one call of Deps.Watch.
type watch struct {
	machine, session string
	on               bool
}

func newSite(t *testing.T, options webws.Options) *site {
	t.Helper()
	s := &site{t: t, log: testutil.CaptureLog(t), sessions: map[string]*session{}, ended: map[string]bool{}}
	s.hub = webws.New(webws.Deps{LoginValid: s.loginValid, Session: s.session, Watch: s.watch}, options)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.hub.ServeHTTP(w, r.WithContext(auth.WithWebSession(r.Context(), r.Header.Get("Login"))))
	})
	server, slow := httptest.NewServer(handler), httptest.NewUnstartedServer(handler)
	slow.Listener = s.network.Listen(slow.Listener)
	slow.Start()
	s.url, s.slowURL = server.URL, slow.URL
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		assert.NoError(t, s.hub.Close(ctx))
		server.Close()
		slow.Close()
		testutil.NothingRunning(t, "internal/webws.")
		assert.NotContains(t, s.log.String(), secret)
		s.requireWatchedByNobody()
	})
	return s
}

// page connects a page of the login "owner".
func (s *site) page() *testutil.WebClient {
	s.t.Helper()
	return s.pageOf("owner")
}

func (s *site) pageOf(login string) *testutil.WebClient {
	s.t.Helper()
	return testutil.DialWeb(s.t, s.url, http.Header{"Login": {login}})
}

func (s *site) slowPage() *testutil.WebClient {
	s.t.Helper()
	return testutil.DialWeb(s.t, s.slowURL, http.Header{"Login": {"owner"}})
}

// add makes a session of the machine.
func (s *site) add(id, machine string) *session {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sessions[id] = &session{machine: machine, lock: make(chan struct{}, 1)}
	return s.sessions[id]
}

// set changes what the server answers while it is running.
func (s *site) set(change func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	change()
}

func (s *site) loginValid(ctx context.Context, id string) (bool, error) {
	s.mu.Lock()
	checking := s.checking
	s.mu.Unlock()
	if checking != nil {
		checking()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.ended[id], errors.Join(s.fault, ctx.Err())
}

func (s *site) session(ctx context.Context, id string, answer func(push.Subscription)) error {
	s.mu.Lock()
	found, fault := s.sessions[id], s.fault
	s.mu.Unlock()
	if fault != nil {
		return fault
	}
	if found == nil {
		return apierr.SessionNotFound()
	}
	select {
	case found.lock <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-found.lock }()
	if ctx.Err() != nil { // both were possible, but the database would not have begun
		return ctx.Err()
	}
	if found.gone {
		return apierr.SessionNotFound()
	}
	answer(push.Subscription{Session: view(id, found.version), MachineID: found.machine, Epoch: "test", Revision: protocol.Revision(fmt.Sprint(found.version))})
	if found.answered != nil {
		found.answered()
	}
	return nil
}

// write does something with a session while it is locked, as everybody who pushes
// something about it.
func (s *site) write(id string, do func(*session)) {
	s.mu.Lock()
	found := s.sessions[id]
	s.mu.Unlock()
	found.lock <- struct{}{}
	defer func() { <-found.lock }()
	do(found)
}

// approve pushes the next version of the session, for those who watch it.
func (s *site) approve(id string) {
	s.write(id, func(found *session) {
		if !found.gone {
			found.version++
			s.hub.Publish(approval(id, found.version))
		}
	})
}

func (s *site) remove(id string) {
	s.write(id, func(found *session) {
		if !found.gone {
			found.gone = true
			s.hub.Publish(push.Event{Message: sessionRemoved(id)})
		}
	})
}

// watch takes a moment, so that two calls can overtake each other if the hub allows it.
func (s *site) watch(machine, session string, on bool) {
	time.Sleep(rand.N(20 * time.Microsecond)) //nolint:gosec // no secret
	s.mu.Lock()
	defer s.mu.Unlock()
	s.watches = append(s.watches, watch{machine, session, on})
}

// watched returns the calls of Deps.Watch since the last time.
func (s *site) watched() []watch {
	s.mu.Lock()
	defer s.mu.Unlock()
	defer func() { s.watches = nil }()
	return s.watches
}

// waitWatched returns once these were the calls of Deps.Watch since the last time.
func (s *site) waitWatched(expected ...watch) {
	s.t.Helper()
	require.EventuallyWithT(s.t, func(c *assert.CollectT) {
		s.mu.Lock()
		defer s.mu.Unlock()
		assert.Equal(c, expected, s.watches)
	}, timeout, time.Millisecond)
	s.watched()
}

func (s *site) requireWatchedByNobody() {
	s.t.Helper()
	for _, machine := range []string{m1, m2} {
		assert.Empty(s.t, s.hub.Watched(machine))
	}
}

// logs returns once the log has text.
func (s *site) logs(text string) {
	s.t.Helper()
	require.Eventually(s.t, func() bool { return strings.Contains(s.log.String(), text) }, timeout, time.Millisecond)
}

func view(id string, version int) protocol.Session {
	title := fmt.Sprint(secret, " ", version)
	return protocol.Session{
		ID: id, ProjectID: "p", Agent: protocol.AgentKindCodex, Title: &title,
		CreatedAt: "2026-01-02T03:04:05.678Z", UpdatedAt: "2026-01-02T03:04:05.678Z",
	}
}

func approval(sessionID string, version int) push.Event {
	return push.Event{SessionID: sessionID, Message: protocol.ApprovalPush{
		Type: protocol.ApprovalPushTypeApproval, SessionID: sessionID, RecordID: version,
		State: protocol.ApprovalState{Status: protocol.ApprovalStateStatusPending},
	}}
}

// record is what an agent has written.
func record(sessionID string, id int, text string) push.Event {
	body, err := protocol.Marshal(protocol.AgentMessageBody{Text: text})
	if err != nil {
		panic(err)
	}
	message := "m"
	return push.Event{SessionID: sessionID, Message: protocol.RecordPush{
		Type: protocol.RecordPushTypeRecord, SessionID: sessionID, Record: protocol.TimelineRecord{
			ID: int64(id), TurnID: "t", At: "2026-01-02T03:04:05.678Z", Kind: "agent_message", MessageID: &message, Body: body,
		},
	}}
}

func sessionPush(id string, version int) protocol.SessionPush {
	return protocol.SessionPush{Type: protocol.SessionPushTypeSession, Session: view(id, version)}
}

func subscribed(id string, version int) protocol.SubscribedPush {
	return protocol.SubscribedPush{Type: protocol.SubscribedPushTypeSubscribed, Session: view(id, version)}
}

func sessionRemoved(id string) protocol.SessionRemovedPush {
	return protocol.SessionRemovedPush{Type: protocol.SessionRemovedPushTypeSessionRemoved, SessionID: id}
}

func machineRemoved(id string) protocol.MachineRemovedPush {
	return protocol.MachineRemovedPush{Type: protocol.MachineRemovedPushTypeMachineRemoved, MachineID: id}
}

func delta(sessionID, text string) *protocol.LivePush {
	event, err := protocol.Marshal(protocol.MessageDeltaEvent{Kind: "message_delta", MessageID: "m", Text: text})
	if err != nil {
		panic(err)
	}
	return &protocol.LivePush{Type: protocol.LivePushTypeLive, SessionID: sessionID, TurnID: "t", Event: event}
}
