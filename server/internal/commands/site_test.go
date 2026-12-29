//go:build integration

package commands_test

import (
	"context"
	"encoding/json"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const (
	timeout = 20 * time.Second // ends a test that would otherwise hang
	never   = time.Hour        // for a limit that must not matter
	text    = "please keep this out of the log"
)

// machine stands in for the gateway and one machine behind it. Like the gateway,
// it only takes messages while there is a connection, and stays online until
// Disconnected has returned.
type machine struct {
	t  *testing.T
	id string

	mu        sync.Mutex
	connected bool
	online    bool
	refuses   error // what Send answers, whatever the connection is
	sent      []protocol.CenterToEdge
	onCommand func(m *protocol.Command) // called by Send after it has taken, or refused, a command
	onAck     func(id string)
}

func (m *machine) Send(machineID string, message protocol.CenterToEdge) error {
	_, err := protocol.EncodeCenterToEdge(message)
	assert.NoError(m.t, err, "%T", message)
	assert.Equal(m.t, m.id, machineID)
	m.mu.Lock()
	switch {
	case m.refuses != nil:
		err = m.refuses
	case !m.connected:
		err = edgegw.ErrOffline
	default:
		m.sent = append(m.sent, message)
	}
	onCommand, onAck := m.onCommand, m.onAck
	m.mu.Unlock()
	switch message := message.(type) {
	case *protocol.Command:
		if onCommand != nil {
			onCommand(message)
		}
	case *protocol.CommandResultAck:
		if onAck != nil {
			onAck(message.CommandID)
		}
	}
	return err
}

func (m *machine) Online(machineID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return machineID == m.id && m.online
}

func (m *machine) set(change func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	change()
}

func received[T protocol.CenterToEdge](m *machine) []T {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := []T{}
	for _, message := range m.sent {
		if message, ok := message.(T); ok {
			list = append(list, message)
		}
	}
	return list
}

// commands returns the ids of the commands that the machine has got.
func (m *machine) commands() []string {
	list := []string{}
	for _, c := range received[*protocol.Command](m) {
		list = append(list, c.CommandID)
	}
	return list
}

func (m *machine) acks() []string {
	list := []string{}
	for _, ack := range received[*protocol.CommandResultAck](m) {
		list = append(list, ack.CommandID)
	}
	return list
}

// asked returns the ids in the latest question of the server.
func (m *machine) asked() []string {
	all := received[*protocol.CommandsPending](m)
	require.NotEmpty(m.t, all, "no commands_pending")
	return all[len(all)-1].CommandIDs
}

// alarms stands in for time.After: a limit of Run is reached when the test says so.
type alarms struct {
	t  *testing.T
	mu sync.Mutex
	of map[time.Duration]chan time.Time
}

func (s *site) alarms() *alarms {
	a := &alarms{t: s.t, of: map[time.Duration]chan time.Time{}}
	s.commands.SetAfter(a.after)
	return a
}

func (a *alarms) after(limit time.Duration) <-chan time.Time { return a.alarm(limit) }

func (a *alarms) alarm(limit time.Duration) chan time.Time {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.of[limit] == nil {
		a.of[limit] = make(chan time.Time)
	}
	return a.of[limit]
}

// ring returns once Run has noticed that it has waited for so long.
func (a *alarms) ring(limit time.Duration) {
	a.t.Helper()
	select {
	case a.alarm(limit) <- time.Time{}:
	case <-time.After(timeout):
		a.t.Fatalf("nobody waits for %v", limit)
	}
}

// pages is the publisher. before is called with every command before it is pushed.
type pages struct {
	*testutil.Recorder
	before func(c protocol.CommandState)
}

func (p *pages) Publish(events ...push.Event) {
	for _, event := range events {
		if m, ok := event.Message.(protocol.CommandPush); ok && p.before != nil {
			p.before(m.Command)
		}
		p.Recorder.Publish(event)
	}
}

type site struct {
	t        *testing.T
	pool     *pgxpool.Pool
	store    *store.Store
	recorder *pages
	log      *testutil.Log
	machine  *machine
	commands *commands.Service
	session  string

	mu  sync.Mutex
	now time.Time
}

var patient = commands.Options{Deadline: never, RunLimit: never}

// newSite returns a server with one machine, which is connected, and one session.
func newSite(t *testing.T, o commands.Options) *site {
	t.Helper()
	s := &site{
		t: t, pool: testutil.NewDB(t), log: testutil.CaptureLog(t), recorder: &pages{Recorder: testutil.NewRecorder(t)},
		machine: &machine{t: t, id: ids.New(), connected: true, online: true},
		session: ids.New(), now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
	}
	s.store = store.New(s.pool, s.recorder)
	s.commands = commands.New(s.store, s.machine, s.clock, o)
	s.addMachine(s.machine.id)
	s.execute(`INSERT INTO project (id, machine_id, path, name, created_at) VALUES ('p', $1, '/p', 'p', now())`, s.machine.id)
	s.execute(`INSERT INTO session (id, project_id, agent, title, chosen_options, created_at, updated_at)
		VALUES ($1, 'p', 'codex', '0', '{}', now(), now())`, s.session)
	return s
}

func (s *site) addMachine(id string) {
	s.t.Helper()
	s.execute(`INSERT INTO machine (id, name, credential_hash, created_at) VALUES ($1, 'm', 'hash', now())`, id)
}

func (s *site) execute(sql string, args ...any) {
	s.t.Helper()
	_, err := s.pool.Exec(s.t.Context(), sql, args...)
	require.NoError(s.t, err)
}

func (s *site) clock() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now
}

func (s *site) pass(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = s.now.Add(d)
}

var checkDir = protocol.CheckDirParams{Path: "/secret/place"}

func (s *site) prompt() protocol.PromptParams {
	return protocol.PromptParams{SessionID: s.session, TurnID: "t", Text: text, Agent: "codex", Cwd: "/p"}
}

// create stores a command as its own transaction, after which it is sent.
func (s *site) create(kind protocol.CommandKind, params any) (id string) {
	s.t.Helper()
	require.NoError(s.t, s.store.Tx(s.t.Context(), func(tx *store.Tx) (err error) {
		id, err = s.commands.Create(s.t.Context(), tx, s.machine.id, nil, kind, params)
		return err
	}))
	return id
}

func (s *site) checkDir() string {
	s.t.Helper()
	return s.create(protocol.CommandKindCheckDir, checkDir)
}

// createPrompt stores a command of the session.
func (s *site) createPrompt() (id string) {
	s.t.Helper()
	require.NoError(s.t, s.store.InSession(s.t.Context(), s.session, func(tx *store.Tx, _ dbgen.Session) (err error) {
		id, err = s.commands.Create(s.t.Context(), tx, s.machine.id, &s.session, protocol.CommandKindPrompt, s.prompt())
		return err
	}))
	return id
}

func (s *site) disconnect() {
	s.t.Helper()
	s.machine.set(func() { s.machine.connected = false })
	require.NoError(s.t, s.commands.Disconnected(s.t.Context(), s.machine.id))
	s.machine.set(func() { s.machine.online = false })
}

func (s *site) connect() {
	s.t.Helper()
	s.machine.set(func() { s.machine.connected = true })
	require.NoError(s.t, s.commands.Connected(s.t.Context(), s.machine.id))
	s.machine.set(func() { s.machine.online = true })
}

func (s *site) reconnect() { s.t.Helper(); s.disconnect(); s.connect() }

func ok(id, result string) *protocol.CommandResult {
	raw := json.RawMessage(result)
	m := &protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: id, OK: true, Result: &raw}
	if result == "" {
		m.Result = nil
	}
	return m
}

const resolved = `{"resolvedPath":"/secret/place"}`

func failed(id string, code protocol.ErrorCode, message string) *protocol.CommandResult {
	return &protocol.CommandResult{
		Type: protocol.CommandResultTypeCommandResult, CommandID: id,
		Error: &protocol.ErrorDetail{Code: code, Message: message},
	}
}

func seen(m *protocol.CommandResult) protocol.SeenCommand {
	return protocol.SeenCommand{CommandID: m.CommandID, OK: m.OK, Result: m.Result, Error: m.Error}
}

func state(m protocol.CommandsState) *protocol.CommandsState {
	m.Type = protocol.CommandsStateTypeCommandsState
	return &m
}

func (s *site) result(m *protocol.CommandResult) {
	s.t.Helper()
	require.NoError(s.t, s.commands.HandleResult(s.t.Context(), s.machine.id, m))
}

func (s *site) state(m protocol.CommandsState) {
	s.t.Helper()
	require.NoError(s.t, s.commands.HandleState(s.t.Context(), s.machine.id, state(m)))
}

func (s *site) row(id string) dbgen.Command {
	s.t.Helper()
	row, err := s.store.Read().GetCommand(context.Background(), id)
	require.NoError(s.t, err)
	return row
}

func (s *site) status(id string) protocol.CommandStatus {
	s.t.Helper()
	return protocol.CommandStatus(s.row(id).Status)
}

func (s *site) count(what string) (n int) {
	s.t.Helper()
	require.NoError(s.t, s.pool.QueryRow(context.Background(), `SELECT count(*) FROM `+what).Scan(&n))
	return n
}

// waitFor returns once the query answers true. It can be called from any goroutine.
func (s *site) waitFor(query string, args ...any) {
	s.t.Helper()
	assert.Eventually(s.t, func() (yes bool) {
		return s.pool.QueryRow(context.Background(), query, args...).Scan(&yes) == nil && yes
	}, timeout, time.Millisecond, query)
}

func (s *site) waitForStatus(id string, status protocol.CommandStatus) {
	s.t.Helper()
	s.waitFor(`SELECT status = $2 FROM command WHERE id = $1`, id, status)
}

// pushes returns what the pages were told about the command, in that order.
func (s *site) pushes(id string) []protocol.CommandState {
	s.t.Helper()
	list := []protocol.CommandState{}
	for _, event := range s.recorder.Events() {
		if m, ok := event.Message.(protocol.CommandPush); ok && m.Command.ID == id {
			assert.Empty(s.t, event.SessionID, "for every page")
			list = append(list, m.Command)
		}
	}
	return list
}

func (s *site) statuses(id string) []protocol.CommandStatus {
	s.t.Helper()
	list := []protocol.CommandStatus{}
	for _, state := range s.pushes(id) {
		list = append(list, state.Status)
	}
	return list
}

// finishes notes each call of OnFinished.
type finishes struct {
	mu   sync.Mutex
	list []commands.Outcome
	rows []dbgen.Command
	err  error // what it returns
}

func (f *finishes) add(_ context.Context, _ *store.Tx, c dbgen.Command, o commands.Outcome) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.list, f.rows = append(f.list, o), append(f.rows, c)
	return f.err
}

func (f *finishes) all() []commands.Outcome {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]commands.Outcome{}, f.list...)
}

func (s *site) finishes(kind protocol.CommandKind) *finishes {
	f := &finishes{}
	s.commands.OnFinished(kind, f.add)
	return f
}
