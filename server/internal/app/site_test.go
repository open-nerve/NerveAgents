//go:build integration

package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// This file is a complete server for tests: over real HTTP, with a real database and a
// real Redis, simulated edge programs and simulated pages.

// secret is in every text that the tests send, and must never be logged.
const secret = "secret"

const (
	origin = "https://na.example"
	base   = "/nerve"
)

// center is the server on one database. It can be stopped and started again, which
// takes some milliseconds, as often as a test likes.
type center struct {
	*testutil.Console // of the database

	t       *testing.T
	log     *testutil.Log
	pool    *pgxpool.Pool // of the test, not of the server
	limits  limits        // of the next start
	network *testutil.HeldNetwork
	line    testutil.Line

	mu      sync.Mutex
	current *process
}

// process is what ends with a stop of the server.
type process struct {
	app   *App
	http  *httptest.Server
	pool  *pgxpool.Pool
	redis *redis.Client
}

// newCenter returns a server that is running, with an account and nothing else. When
// the test ends, it is stopped if necessary, and must have left nothing behind.
func newCenter(t *testing.T, change ...func(*limits)) *center {
	t.Helper()
	log := testutil.CaptureLog(t)
	pool := testutil.NewDB(t)
	testutil.NewAccount(t, pool)
	c := &center{
		Console: testutil.NewConsole(t, pool), t: t, log: log, pool: pool, limits: defaults(), network: &testutil.HeldNetwork{},
	}
	c.limits.pages.KeepaliveInterval = time.Hour // which would come between the other messages
	for _, fn := range change {
		fn(&c.limits)
	}
	t.Cleanup(func() {
		if c.running() != nil {
			c.stop()
		}
		assert.NotContains(t, log.String(), secret)
		assert.NotContains(t, log.String(), testutil.Password)
	})
	c.start()
	return c
}

func (c *center) running() *process {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.current
}

func (c *center) setRunning(p *process) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.current = p
}

// open connects to the database and to Redis, as the program does.
func (c *center) open() (*process, Deps) {
	c.t.Helper()
	pool, err := db.Open(context.Background(), c.pool.Config().ConnString())
	require.NoError(c.t, err)
	defer pool.Close()
	p := &process{pool: c.line.Pool(c.t, pool, pool.Config().MaxConns), redis: testutil.SharedRedis(c.t)}
	return p, Deps{Config: config.Config{PublicURL: origin + base}, Pool: p.pool, Redis: p.redis, Version: "test", Now: time.Now}
}

// start starts the server. Its address is a new one each time, see url.
func (c *center) start() {
	c.t.Helper()
	p, d := c.open()
	var err error
	p.app, err = start(context.Background(), d, c.limits)
	require.NoError(c.t, err)
	p.http = httptest.NewUnstartedServer(p.app.Handler())
	p.http.Listener = c.network.Listen(p.http.Listener)
	p.http.Start()
	c.setRunning(p)
}

// stop ends the server the way the program does, and returns when nothing is left of it.
// What is still going on after limits.grace is cut off.
func (c *center) stop() {
	c.t.Helper()
	p := c.running()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if !assert.NoError(c.t, p.app.Close(ctx)) {
		p.http.CloseClientConnections()
	}
	p.end(c.t)
	c.setRunning(nil)
}

// end closes what the server has used, after App.Close.
func (p *process) end(t *testing.T) {
	t.Helper()
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		p.http.Close()
		assert.NoError(t, p.redis.Close())
		p.pool.Close()
	}()
	testutil.Receive(t, "the end of the connections", closed)
}

func (c *center) restart() { c.t.Helper(); c.stop(); c.start() }

// url returns the address of a path below the API, or nothing if no server is running.
func (c *center) url(path string) string {
	p := c.running()
	if p == nil {
		return ""
	}
	return p.http.URL + base + "/api" + path
}

// signIn returns a new browser, whose login outlives a restart of the server.
func (c *center) signIn() *testutil.Browser {
	c.t.Helper()
	b := testutil.NewBrowser(c.t, origin, func() string { return c.url("") })
	b.SignIn(testutil.Password)
	return b
}

// watch opens the web socket of the page and subscribes to the session, which has to be
// there.
func (c *center) watch(b *testutil.Browser, sessionID string) *testutil.WebClient {
	c.t.Helper()
	page := b.Connect()
	page.Subscribe(sessionID)
	require.Equal(c.t, sessionID, testutil.Pushed[protocol.SubscribedPush](page).Session.ID)
	return page
}

// machine is a worker machine. Its edge program does only what the test tells it to do.
type machine struct {
	*testutil.EdgeClient // the latest connection

	c              *center
	id, credential string
}

// addMachine enrols a machine, which does not connect yet.
func (c *center) addMachine(b *testutil.Browser) *machine {
	c.t.Helper()
	id, credential := b.Enroll("secret-host")
	return &machine{c: c, id: id, credential: credential}
}

// dial opens a connection and introduces the machine on it, as it does by itself after
// a connection has ended. The answer is for Expect.
func (m *machine) dial() {
	m.c.t.Helper()
	m.EdgeClient = testutil.DialEdge(m.c.t, m.c.url("/edge/ws"))
	m.Hello(m.id, m.credential)
}

// connect is dial for a machine that is accepted. It returns the commands that the
// server asks about, which are for settle to answer, when the machine is online.
func (m *machine) connect() (pending []string) {
	m.c.t.Helper()
	m.dial()
	testutil.Expect[*protocol.HelloOK](m.EdgeClient)
	pending = testutil.Expect[*protocol.CommandsPending](m.EdgeClient).CommandIDs
	m.waitUntil(true)
	return pending
}

// waitUntil returns once the machine counts as online, or no longer does.
func (m *machine) waitUntil(online bool) {
	m.c.t.Helper()
	gateway := m.c.running().app.gateway
	require.Eventually(m.c.t, func() bool { return gateway.Online(m.id) == online }, 20*time.Second, time.Millisecond)
}

// disconnect cuts the connection and waits until the server has noticed.
func (m *machine) disconnect() { m.c.t.Helper(); m.Close(); m.waitUntil(false) }

// settle tells the server what the machine knows of the commands that it was asked
// about.
func (m *machine) settle(state protocol.CommandsState) {
	m.c.t.Helper()
	state.Type = protocol.CommandsStateTypeCommandsState
	state.Running = append([]string{}, state.Running...) // no null
	state.Seen = append([]protocol.SeenCommand{}, state.Seen...)
	state.Unseen = append([]string{}, state.Unseen...)
	m.Send(&state)
}

// command returns the next command of this kind, and its parameters.
func command[T any](m *machine, kind protocol.CommandKind) (id string, params T) {
	m.c.t.Helper()
	got := testutil.Expect[*protocol.Command](m.EdgeClient)
	require.Equal(m.c.t, kind, got.Kind)
	require.NoError(m.c.t, json.Unmarshal(got.Params, &params))
	return got.CommandID, params
}

// done reports the result of a command, and waits until the server has it.
func (m *machine) done(commandID string, result any) {
	m.c.t.Helper()
	m.result(commandID, result)
	require.Equal(m.c.t, commandID, testutil.Expect[*protocol.CommandResultAck](m.EdgeClient).CommandID)
}

// result is done for a server that may be gone before it can confirm the result.
func (m *machine) result(commandID string, result any) {
	m.c.t.Helper()
	encoded := encode(m.c.t, result)
	m.Send(&protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: commandID, OK: true, Result: &encoded})
}

func encode(t *testing.T, v any) json.RawMessage {
	t.Helper()
	data, err := json.Marshal(v)
	require.NoError(t, err)
	return data
}

// addProject adds a project, whose directory the machine confirms.
func (m *machine) addProject(b *testutil.Browser) protocol.Project {
	m.c.t.Helper()
	answer := b.Sending("POST", "/machines/"+m.id+"/projects", `{"path":"/secret/place"}`)
	id, params := command[protocol.CheckDirParams](m, protocol.CommandKindCheckDir)
	m.done(id, protocol.CheckDirResult{ResolvedPath: params.Path})
	return testutil.Decode[protocol.Project](m.c.t, testutil.Receive(m.c.t, "the new project", answer))
}

// addSession makes a project and a session in it. The machine has to be online.
func (m *machine) addSession(b *testutil.Browser) (sessionID string) {
	m.c.t.Helper()
	return m.c.newSession(b, m.addProject(b).ID)
}

func (c *center) newSession(b *testutil.Browser, projectID string) (id string) {
	c.t.Helper()
	return testutil.Decode[protocol.Session](c.t,
		b.Send("POST", "/projects/"+projectID+"/sessions", `{"agent":"codex","options":{}}`)).ID
}

// prompt sends a message of the user, and returns the turn and the command that the
// machine has got for it.
func (m *machine) prompt(b *testutil.Browser, sessionID string) (turnID, commandID string) {
	m.c.t.Helper()
	response := testutil.Decode[protocol.PromptResponse](m.c.t,
		b.Send("POST", "/sessions/"+sessionID+"/prompt", `{"text":"a secret question"}`))
	id, params := command[protocol.PromptParams](m, protocol.CommandKindPrompt)
	require.Equal(m.c.t, response.CommandID, id)
	require.Equal(m.c.t, response.TurnID, params.TurnID)
	require.Equal(m.c.t, new(true), params.TrackTools)
	return response.TurnID, response.CommandID
}

// report reports records of a session. The confirmation is for Expect.
func (m *machine) report(sessionID string, records ...protocol.DurableRecord) {
	m.c.t.Helper()
	m.Send(&protocol.Records{Type: protocol.RecordsTypeRecords, SessionID: sessionID, Records: records})
}

// reported is report for records that the server confirms.
func (m *machine) reported(sessionID string, records ...protocol.DurableRecord) {
	m.c.t.Helper()
	m.report(sessionID, records...)
	require.Equal(m.c.t, records[len(records)-1].Seq, testutil.Expect[*protocol.RecordsAck](m.EdgeClient).AckedSeq)
}

func record(t *testing.T, seq int, turnID, kind string, body any) protocol.DurableRecord {
	return protocol.DurableRecord{Seq: seq, TurnID: turnID, At: protocol.FormatTime(time.Now()), Kind: kind, Body: encode(t, body)}
}

func tracked(r protocol.DurableRecord) protocol.DurableRecord {
	r.EventID = ptr(fmt.Sprintf("event_%d", r.Seq))
	return r
}

func tracking(t *testing.T, turnID string) protocol.DurableRecord {
	return tracked(record(t, 1, turnID, "tool_tracking", protocol.ToolTrackingBody{Mode: "enabled"}))
}

func message(t *testing.T, seq int, turnID string) protocol.DurableRecord {
	r := record(t, seq, turnID, "agent_message", protocol.AgentMessageBody{Text: "a secret answer"})
	r.NativeID = ptr(fmt.Sprint("n", seq))
	return r
}

func turnEnd(t *testing.T, seq int, turnID string) protocol.DurableRecord {
	return record(t, seq, turnID, "turn_end", protocol.TurnEndBody{Reason: protocol.TurnEndReasonCompleted})
}

// next returns the next n messages for the page in short, except for those about
// commands and live content, which come another way and so at any time.
func next(t *testing.T, page *testutil.WebClient, n int) []string {
	t.Helper()
	list := []string{}
	for len(list) < n {
		switch m := testutil.Pushed[any](page).(type) {
		case protocol.CommandPush, protocol.LivePush:
		case protocol.RecordPush:
			list = append(list, "record "+m.Record.Kind)
		case protocol.TurnPush:
			list = append(list, "turn "+string(m.Turn.Status))
		case protocol.ApprovalPush:
			list = append(list, "approval "+string(m.State.Status))
		case protocol.SessionPush:
			state := "idle"
			if m.Session.CurrentTurn != nil {
				state = string(m.Session.CurrentTurn.Status)
			}
			list = append(list, "session "+state)
		case protocol.MachinePush:
			list = append(list, "machine "+string(m.Machine.Status))
		case protocol.SessionRemovedPush:
			list = append(list, "session removed")
		case protocol.MachineRemovedPush:
			list = append(list, "machine removed")
		default:
			t.Fatalf("not expected here: %T", m)
		}
	}
	return list
}

// logged returns once this is in the log.
func (c *center) logged(message string) {
	c.t.Helper()
	require.Eventually(c.t, func() bool { return strings.Contains(c.log.String(), message) }, 20*time.Second, time.Millisecond, message)
}

// faults returns what the log says about errors.
func (c *center) faults() (lines []string) {
	for line := range strings.Lines(c.log.String()) {
		if strings.Contains(line, `"level":"ERROR"`) {
			lines = append(lines, line)
		}
	}
	return lines
}
