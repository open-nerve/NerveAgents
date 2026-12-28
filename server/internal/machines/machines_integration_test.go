//go:build integration

package machines_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/machines"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const timeout = 20 * time.Second // ends a test that would otherwise hang

var linux = protocol.MachineOS{Platform: "linux", Arch: "arm64", Hostname: "build-box"}

// site is a server with only the routes of the machines.
type site struct {
	t        *testing.T
	pool     *pgxpool.Pool
	store    *store.Store
	machines *machines.Service
	recorder *testutil.Recorder
	handler  http.Handler
	log      *testutil.Log

	mu       sync.Mutex
	now      time.Time
	online   map[string]bool
	onOnline func() // called once, by the next question whether a machine is online
	removed  []string
}

func newSite(t *testing.T) *site {
	t.Helper()
	s := &site{
		t: t, pool: testutil.NewDB(t), log: testutil.CaptureLog(t), recorder: testutil.NewRecorder(t),
		now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC), online: map[string]bool{},
	}
	s.store = store.New(s.pool, s.recorder)
	s.machines = machines.New(s.store, s.isOnline, s.clock)
	s.machines.OnRemoved(func(id string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.removed = append(s.removed, id)
	})
	r := chi.NewRouter()
	s.machines.Routes(r)
	s.handler = r
	return s
}

func (s *site) clock() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now
}

func (s *site) wait(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = s.now.Add(d)
}

func (s *site) isOnline(id string) bool {
	s.mu.Lock()
	online, hook := s.online[id], s.onOnline
	s.onOnline = nil
	s.mu.Unlock()
	if hook != nil {
		hook()
	}
	return online
}

func (s *site) setOnline(id string, online bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.online[id] = online
}

func (s *site) allRemoved() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.removed
}

// add enrols a machine as package enroll does.
func (s *site) add(os protocol.MachineOS) (id, credential string) {
	s.t.Helper()
	require.NoError(s.t, s.store.Tx(s.t.Context(), func(tx *store.Tx) (err error) {
		id, credential, err = s.machines.Add(s.t.Context(), tx, os)
		return err
	}))
	return id, credential
}

type option func(*http.Request)

func until(ctx context.Context) option { return func(r *http.Request) { *r = *r.WithContext(ctx) } }

// send makes a request as the web page would, and checks that the answer has
// the format of the protocol.
func (s *site) send(method, path, body string, options ...option) *httptest.ResponseRecorder {
	s.t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	for _, o := range options {
		o(r)
	}
	res := httptest.NewRecorder()
	s.handler.ServeHTTP(res, r)

	definition := "Machine"
	switch {
	case res.Code >= 400:
		definition = "ErrorBody"
	case res.Code == http.StatusNoContent:
		assert.Empty(s.t, res.Body.String())
		return res
	case path == "/machines":
		definition = "MachineList"
	}
	assert.NoError(s.t, protocol.Validate(definition, res.Body.Bytes()), "%s %s: %s", method, path, res.Body)
	return res
}

func (s *site) get(id string) protocol.Machine {
	s.t.Helper()
	res := s.send("GET", "/machines/"+id, "")
	require.Equal(s.t, http.StatusOK, res.Code, res.Body.String())
	var machine protocol.Machine
	require.NoError(s.t, json.Unmarshal(res.Body.Bytes(), &machine))
	return machine
}

func (s *site) rename(id, name string, options ...option) *httptest.ResponseRecorder {
	s.t.Helper()
	body, err := json.Marshal(protocol.RenameRequest{Name: name})
	require.NoError(s.t, err)
	return s.send("PATCH", "/machines/"+id, string(body), options...)
}

func (s *site) hello(id, credential string, version int) *protocol.HelloRejected {
	s.t.Helper()
	rejected, err := s.machines.Hello(s.t.Context(), &protocol.Hello{
		Type: protocol.HelloTypeHello, MachineID: id, Credential: credential,
		ProtocolVersion: version, EdgeVersion: "0.9.0",
	})
	require.NoError(s.t, err)
	if rejected != nil {
		data, err := json.Marshal(rejected)
		require.NoError(s.t, err)
		assert.NoError(s.t, protocol.Validate("HelloRejected", data), "%s", data)
	}
	return rejected
}

// events returns what has been published since the first n events.
func (s *site) events(n int) []push.Event { return s.recorder.Events()[n:] }

func (s *site) count() int { return len(s.recorder.Events()) }

func pushed(machine protocol.Machine) push.Event {
	return push.Event{Message: protocol.MachinePush{Type: protocol.MachinePushTypeMachine, Machine: machine}}
}

func removedPush(id string) push.Event {
	return push.Event{Message: protocol.MachineRemovedPush{Type: protocol.MachineRemovedPushTypeMachineRemoved, MachineID: id}}
}

func requireError(t *testing.T, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	var body protocol.ErrorBody
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	assert.Equal(t, code, body.Error.Code)
}

func (s *site) execute(sql string, args ...any) {
	s.t.Helper()
	_, err := s.pool.Exec(s.t.Context(), sql, args...)
	require.NoError(s.t, err)
}

// breakWrites makes the database fail every change of a machine.
func (s *site) breakWrites() {
	s.execute(`CREATE FUNCTION broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'broken'; END $$`)
	s.execute(`CREATE TRIGGER broken BEFORE INSERT OR UPDATE OR DELETE ON machine FOR EACH ROW EXECUTE FUNCTION broken()`)
}

func TestAdd_TheNewMachine_IsListedAndAnnounced(t *testing.T) {
	s := newSite(t)
	res := s.send("GET", "/machines", "")
	assert.JSONEq(t, `{"items":[]}`, res.Body.String())

	id, credential := s.add(linux)
	assert.True(t, ids.Valid(id), id)
	assert.Len(t, credential, 43)
	want := protocol.Machine{
		ID: id, Name: "build-box", Status: protocol.MachineStateOffline, OS: &linux,
		Agents: []protocol.AgentStatus{},
	}
	assert.Equal(t, want, s.get(id))
	assert.Equal(t, []push.Event{pushed(want)}, s.events(0))

	s.wait(time.Second)
	second, _ := s.add(linux)
	var list protocol.MachineList
	require.NoError(t, json.Unmarshal(s.send("GET", "/machines", "").Body.Bytes(), &list))
	require.Len(t, list.Items, 2)
	assert.Equal(t, []string{id, second}, []string{list.Items[0].ID, list.Items[1].ID})
}

func TestAdd_RolledBack_AnnouncesNothing(t *testing.T) {
	s := newSite(t)
	err := s.store.Tx(t.Context(), func(tx *store.Tx) error {
		_, _, err := s.machines.Add(t.Context(), tx, linux)
		require.NoError(t, err)
		return assert.AnError
	})
	require.ErrorIs(t, err, assert.AnError)
	assert.Empty(t, s.events(0))
}

func TestAdd_HostNameThatIsNoName_IsMadeOne(t *testing.T) {
	s := newSite(t)
	for given, want := range map[string]string{
		"  build\nbox ":          "buildbox",
		strings.Repeat("机", 300): strings.Repeat("机", 200),
		"\x1b\n ":                "machine",
	} {
		id, _ := s.add(protocol.MachineOS{Platform: "linux", Arch: "x64", Hostname: given})
		machine := s.get(id)
		assert.Equal(t, want, machine.Name, "%q", given)
		assert.Equal(t, want, machine.OS.Hostname, "%q", given)
	}
}

func TestStatus_OnlineOfflineOrNeedsUpgrade(t *testing.T) {
	s := newSite(t)
	id, credential := s.add(linux)
	assert.Equal(t, protocol.MachineStateOffline, s.get(id).Status)

	require.Nil(t, s.hello(id, credential, protocol.Version))
	s.setOnline(id, true)
	require.NoError(t, s.machines.Seen(t.Context(), id))
	assert.Equal(t, protocol.MachineStateOnline, s.get(id).Status)
	s.setOnline(id, false)
	assert.Equal(t, protocol.MachineStateOffline, s.get(id).Status)

	// The server is upgraded: what the machine has reported is old now.
	s.execute(`UPDATE machine SET protocol_version = $1`, protocol.Version+1)
	machine := s.get(id)
	assert.Equal(t, protocol.MachineStateNeedsUpgrade, machine.Status, "although it has been online before")
	assert.NotNil(t, machine.LastSeenAt)
	s.setOnline(id, true)
	assert.Equal(t, protocol.MachineStateOnline, s.get(id).Status)
}

func TestHello_RightCredential_IsAcceptedAndTheVersionsAreStored(t *testing.T) {
	s := newSite(t)
	id, credential := s.add(linux)
	n := s.count()
	require.Nil(t, s.hello(id, credential, protocol.Version))
	machine := s.get(id)
	require.NotNil(t, machine.EdgeVersion)
	assert.Equal(t, "0.9.0", *machine.EdgeVersion)
	assert.Nil(t, machine.LastSeenAt, "Seen does that")
	assert.Empty(t, s.events(n), "whoever takes the connection announces it")
}

func TestHello_WrongCredential_IsRejectedAndNothingIsRecorded(t *testing.T) {
	s := newSite(t)
	id, credential := s.add(linux)
	_, other := s.add(linux)
	n := s.count()
	for _, tc := range []struct{ id, credential string }{
		{id, other},
		{id, credential + "x"},
		{id, credential[1:]},
		{id, ""},
		{ids.New(), credential},
		{"no-id\x00", credential},
	} {
		for _, version := range []int{protocol.Version, protocol.Version + 1} {
			rejected := s.hello(tc.id, tc.credential, version)
			require.NotNil(t, rejected)
			assert.Equal(t, protocol.HelloRejectedReasonCredentialInvalid, rejected.Reason)
			assert.Nil(t, rejected.RequiredProtocolVersion)
		}
	}
	assert.Nil(t, s.get(id).EdgeVersion)
	assert.Equal(t, protocol.MachineStateOffline, s.get(id).Status)
	assert.Empty(t, s.events(n))
}

func TestHello_OtherVersionOfTheProtocol_IsRejectedRecordedAndAnnounced(t *testing.T) {
	s := newSite(t)
	id, credential := s.add(linux)
	for _, version := range []int{protocol.Version + 1, 1 << 40} {
		n := s.count()
		rejected := s.hello(id, credential, version)
		require.NotNil(t, rejected)
		assert.Equal(t, protocol.HelloRejectedReasonProtocolMismatch, rejected.Reason)
		require.NotNil(t, rejected.RequiredProtocolVersion)
		assert.Equal(t, protocol.Version, *rejected.RequiredProtocolVersion)

		machine := s.get(id)
		assert.Equal(t, protocol.MachineStateNeedsUpgrade, machine.Status)
		assert.Equal(t, "0.9.0", *machine.EdgeVersion)
		assert.Equal(t, []push.Event{pushed(machine)}, s.events(n))
	}
}

// A machine that is told that its credential is wrong never tries again. So
// that must not be the answer when nothing could be checked.
func TestHello_DatabaseFails_IsAnErrorAndNoRejection(t *testing.T) {
	s := newSite(t)
	id, credential := s.add(linux)
	hello := &protocol.Hello{
		Type: protocol.HelloTypeHello, MachineID: id, Credential: credential,
		ProtocolVersion: protocol.Version, EdgeVersion: "0.9.0",
	}

	nobody, err := pgxpool.New(t.Context(), "postgres://nobody@127.0.0.1:1/none?sslmode=disable")
	require.NoError(t, err)
	defer nobody.Close()
	rejected, err := machines.New(store.New(nobody, s.recorder), s.isOnline, s.clock).Hello(t.Context(), hello)
	assert.Error(t, err)
	assert.Nil(t, rejected)

	s.breakWrites() // it can be read, but the versions cannot be stored
	rejected, err = s.machines.Hello(t.Context(), hello)
	assert.Error(t, err)
	assert.Nil(t, rejected)
}

func TestUpdateStatus_IsStoredListedAndAnnounced(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(protocol.MachineOS{Platform: "linux", Arch: "x64", Hostname: "old"})
	s.setOnline(id, true)
	version, signedIn := "1.4.0", true
	agents := []protocol.AgentStatus{{Kind: protocol.AgentKindCodex, Installed: true, Version: &version, SignedIn: &signedIn}}
	n := s.count()
	require.NoError(t, s.machines.UpdateStatus(t.Context(), id, &protocol.MachineStatus{
		Type: protocol.MachineStatusTypeMachineStatus, OS: linux, Agents: agents,
	}))
	machine := s.get(id)
	assert.Equal(t, &linux, machine.OS)
	assert.Equal(t, agents, machine.Agents)
	assert.Equal(t, "old", machine.Name, "the name is the user's")
	assert.Equal(t, []push.Event{pushed(machine)}, s.events(n))

	require.NoError(t, s.machines.UpdateStatus(t.Context(), id, &protocol.MachineStatus{
		OS: protocol.MachineOS{Platform: "linux", Arch: "x64", Hostname: "\n"},
	}))
	assert.Equal(t, []protocol.AgentStatus{}, s.get(id).Agents)
	assert.Equal(t, "machine", s.get(id).OS.Hostname)

	n = s.count()
	err := s.machines.UpdateStatus(t.Context(), ids.New(), &protocol.MachineStatus{OS: linux})
	assert.ErrorIs(t, err, store.ErrNotFound)
	assert.Empty(t, s.events(n))
}

func TestSeen_StoresTheTime(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	s.wait(time.Minute + 1234*time.Microsecond)
	n := s.count()
	require.NoError(t, s.machines.Seen(t.Context(), id))
	require.NotNil(t, s.get(id).LastSeenAt)
	assert.Equal(t, "2026-01-02T03:05:05.001Z", *s.get(id).LastSeenAt)
	assert.Empty(t, s.events(n))
	assert.ErrorIs(t, s.machines.Seen(t.Context(), ids.New()), store.ErrNotFound)
}

func TestAnnounce_PushesTheMachineAsItIsNow(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	s.setOnline(id, true)
	n := s.count()
	// Also when the connection that it is about is gone, and its context with it.
	gone, cancel := context.WithCancel(t.Context())
	cancel()
	require.NoError(t, s.machines.Announce(gone, id))
	assert.Equal(t, []push.Event{pushed(s.get(id))}, s.events(n))

	n = s.count()
	require.NoError(t, s.machines.Announce(t.Context(), ids.New()))
	require.NoError(t, s.machines.Announce(t.Context(), "no-id\x00"))
	assert.Empty(t, s.events(n))
}

// holdAnnouncement starts to announce the machine and stops after it has been
// read, before it is published, until release is called.
func (s *site) holdAnnouncement(id string) (release func()) {
	s.t.Helper()
	held, proceed, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	s.mu.Lock()
	s.onOnline = func() { close(held); <-proceed }
	s.mu.Unlock()
	go func() { done <- s.machines.Announce(context.Background(), id) }()
	<-held
	return func() {
		close(proceed)
		require.NoError(s.t, <-done)
	}
}

// mustWait ends the test if done is ready soon. Code that waits as it should never
// makes this fail; code that does not is very likely to be done by then.
func mustWait[T any](t *testing.T, done <-chan T) {
	t.Helper()
	select {
	case <-done:
		t.Fatal("did not wait")
	case <-time.After(300 * time.Millisecond):
	}
}

func TestAnnounce_WhileTheMachineIsRenamed_TheLastEventIsTheNewest(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	n := s.count()
	release := s.holdAnnouncement(id) // has read the old name

	renamed := make(chan *httptest.ResponseRecorder, 1)
	go func() { renamed <- s.rename(id, "new name") }()
	s.waitFor(`SELECT EXISTS (SELECT FROM machine WHERE name = 'new name')`)
	mustWait(t, renamed)
	release()
	res := <-renamed
	require.Equal(t, http.StatusOK, res.Code, res.Body.String())

	events := s.events(n)
	require.Len(t, events, 2)
	assert.Equal(t, pushed(s.get(id)), events[1])
}

func TestAnnounce_WhileTheMachineIsRemoved_TheRemovalComesLast(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	n := s.count()
	release := s.holdAnnouncement(id)

	removed := make(chan *httptest.ResponseRecorder, 1)
	go func() { removed <- s.send("DELETE", "/machines/"+id, "") }()
	s.waitFor(`SELECT NOT EXISTS (SELECT FROM machine)`)
	mustWait(t, removed)
	release()
	assert.Equal(t, http.StatusNoContent, (<-removed).Code)

	events := s.events(n)
	require.Len(t, events, 2)
	assert.Equal(t, removedPush(id), events[1])
}

// waitFor returns once the query answers true.
func (s *site) waitFor(query string) {
	s.t.Helper()
	require.Eventually(s.t, func() (yes bool) {
		return s.pool.QueryRow(s.t.Context(), query).Scan(&yes) == nil && yes
	}, timeout, time.Millisecond)
}

func TestRename(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	longest := strings.Repeat("机", 199) + "🙂"
	for given, want := range map[string]string{"  工作站 1 ": "工作站 1", longest: longest} {
		n := s.count()
		res := s.rename(id, given)
		require.Equal(t, http.StatusOK, res.Code, res.Body.String())
		machine := s.get(id)
		assert.Equal(t, want, machine.Name)
		var answer protocol.Machine
		require.NoError(t, json.Unmarshal(res.Body.Bytes(), &answer))
		assert.Equal(t, machine, answer)
		assert.Equal(t, []push.Event{pushed(machine)}, s.events(n))
	}

	n := s.count()
	for _, name := range []string{"", "   ", "a\nb", longest + "a"} {
		requireError(t, s.rename(id, name), 400, protocol.ErrorCodeInvalidRequest)
	}
	requireError(t, s.send("PATCH", "/machines/"+id, `{"name":1}`), 400, protocol.ErrorCodeInvalidRequest)
	requireError(t, s.rename(ids.New(), "name"), 404, protocol.ErrorCodeMachineNotFound)
	requireError(t, s.rename("x", "name"), 404, protocol.ErrorCodeMachineNotFound)
	requireError(t, s.send("GET", "/machines/"+ids.New(), ""), 404, protocol.ErrorCodeMachineNotFound)
	requireError(t, s.send("GET", "/machines/x", ""), 404, protocol.ErrorCodeMachineNotFound)
	assert.Empty(t, s.events(n))

	_, err := s.machines.Rename(t.Context(), id, " ")
	var refused *apierr.Error
	assert.ErrorAs(t, err, &refused, "also without the route")
}

func TestRemove_DeletesAllOfItAnnouncesItAndReportsIt(t *testing.T) {
	s := newSite(t)
	id, credential := s.add(linux)
	other, otherCredential := s.add(linux)
	s.execute(`INSERT INTO project (id, machine_id, path, name, created_at) VALUES ('p', $1, '/p', 'p', now())`, id)
	n := s.count()

	res := s.send("DELETE", "/machines/"+id, "")
	require.Equal(t, http.StatusNoContent, res.Code, res.Body.String())
	assert.Equal(t, []push.Event{removedPush(id)}, s.events(n))
	assert.Equal(t, []string{id}, s.allRemoved())
	s.waitFor(`SELECT NOT EXISTS (SELECT FROM project)`)

	rejected := s.hello(id, credential, protocol.Version)
	require.NotNil(t, rejected)
	assert.Equal(t, protocol.HelloRejectedReasonCredentialInvalid, rejected.Reason)
	assert.Nil(t, s.hello(other, otherCredential, protocol.Version))

	n = s.count()
	requireError(t, s.send("DELETE", "/machines/"+id, ""), 404, protocol.ErrorCodeMachineNotFound)
	requireError(t, s.send("DELETE", "/machines/x", ""), 404, protocol.ErrorCodeMachineNotFound)
	assert.Empty(t, s.events(n))
	assert.Equal(t, []string{id}, s.allRemoved())
}

// lockRow keeps whoever wants to change the machine waiting until release.
func (s *site) lockRow() (release func()) {
	s.t.Helper()
	tx, err := s.pool.Begin(s.t.Context())
	require.NoError(s.t, err)
	s.t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	_, err = tx.Exec(s.t.Context(), `SELECT FROM machine FOR UPDATE`)
	require.NoError(s.t, err)
	return func() { require.NoError(s.t, tx.Commit(s.t.Context())) }
}

const blocked = `SELECT EXISTS (SELECT FROM pg_stat_activity
	WHERE datname = current_database() AND wait_event_type = 'Lock')`

// A connection that stays open for a removed machine could go on working.
func TestRemove_ClientGoesAway_IsFinishedAndReported(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	n := s.count()
	release := s.lockRow()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- s.send("DELETE", "/machines/"+id, "", until(ctx)) }()
	s.waitFor(blocked)
	cancel()
	mustWait(t, done)
	release()

	assert.Equal(t, http.StatusNoContent, (<-done).Code)
	assert.Equal(t, []string{id}, s.allRemoved())
	assert.Equal(t, []push.Event{removedPush(id)}, s.events(n))
}

func TestRemove_DatabaseThatDoesNotAnswer_IsGivenUp(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	s.machines.SetTimeout(100 * time.Millisecond)
	release := s.lockRow()
	requireError(t, s.send("DELETE", "/machines/"+id, ""), 500, protocol.ErrorCodeInternal)
	release()
	assert.Empty(t, s.allRemoved())
}

// Whether it has been carried out is not known then: the connection is closed,
// but the pages are not told something that may be untrue.
func TestRemove_CommitFails_ClosesTheConnectionOnly(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	n := s.count()
	s.execute(`CREATE FUNCTION broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'broken'; END $$`)
	s.execute(`CREATE CONSTRAINT TRIGGER broken AFTER DELETE ON machine DEFERRABLE INITIALLY DEFERRED
		FOR EACH ROW EXECUTE FUNCTION broken()`)
	requireError(t, s.send("DELETE", "/machines/"+id, ""), 500, protocol.ErrorCodeInternal)
	assert.Equal(t, []string{id}, s.allRemoved())
	assert.Empty(t, s.events(n))
}

func TestRoutes_DatabaseFails_IsNotMachineNotFound(t *testing.T) {
	s := newSite(t)
	id, _ := s.add(linux)
	s.execute(`ALTER TABLE machine RENAME TO gone`)
	requireError(t, s.send("GET", "/machines", ""), 500, protocol.ErrorCodeInternal)
	requireError(t, s.send("GET", "/machines/"+id, ""), 500, protocol.ErrorCodeInternal)
	requireError(t, s.rename(id, "name"), 500, protocol.ErrorCodeInternal)
	requireError(t, s.send("DELETE", "/machines/"+id, ""), 500, protocol.ErrorCodeInternal)
	assert.Error(t, s.machines.Announce(t.Context(), id))
	assert.Empty(t, s.allRemoved())
}
