//go:build integration

package projects_test

import (
	"context"
	"encoding/json"
	"fmt"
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

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/idempotency"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/projects"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const timeout = 20 * time.Second // ends a test that would otherwise hang

// machine stands in for the gateway and the one machine that is connected to it. It
// carries every command out as answer says.
type machine struct {
	s  *site
	id string

	mu        sync.Mutex
	connected bool
	sent      []*protocol.Command
	answer    func(c *protocol.Command) (result string, failure *protocol.ErrorDetail)
	onAck     func() // called when a result is stored, before whoever waits for it learns of it
	working   sync.WaitGroup
}

func (m *machine) Send(machineID string, message protocol.CenterToEdge) error {
	if _, err := protocol.EncodeCenterToEdge(message); err != nil {
		return err
	}
	if _, ok := message.(*protocol.CommandResultAck); ok && m.onAck != nil {
		m.onAck()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if machineID != m.id || !m.connected {
		return edgegw.ErrOffline
	}
	if c, ok := message.(*protocol.Command); ok {
		m.sent = append(m.sent, c)
		answer := m.answer
		m.working.Go(func() { // the sender still has locks
			r := &protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: c.CommandID}
			result, failure := answer(c)
			if r.OK, r.Error = failure == nil, failure; r.OK {
				raw := json.RawMessage(result)
				r.Result = &raw
			}
			assert.NoError(m.s.t, m.s.commands.HandleResult(context.Background(), m.id, r))
		})
	}
	return nil
}

func (m *machine) Online(machineID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return machineID == m.id && m.connected
}

func (m *machine) set(change func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	change()
}

// params returns those of all commands of this kind that the machine has got.
func (m *machine) params(kind protocol.CommandKind) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := []string{}
	for _, c := range m.sent {
		if c.Kind == kind {
			list = append(list, string(c.Params))
		}
	}
	return list
}

// resolve is what the machine answers by default: every directory is there, and all
// that begin with /link are the same one.
func resolve(c *protocol.Command) (string, *protocol.ErrorDetail) {
	switch c.Kind {
	case protocol.CommandKindCheckDir:
		var params protocol.CheckDirParams
		if err := json.Unmarshal(c.Params, &params); err != nil {
			panic(err)
		}
		if strings.HasPrefix(params.Path, "/link") {
			params.Path = "/secret/target"
		}
		return encoded(protocol.CheckDirResult{ResolvedPath: params.Path}), nil
	case protocol.CommandKindPrompt:
		return `{"nativeSessionId":"native"}`, nil
	default:
		return `{}`, nil
	}
}

func encoded(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(data)
}

type site struct {
	*testutil.Page    // of the routes of this package, and of the sessions
	*testutil.Console // of the database

	t        *testing.T
	pool     *pgxpool.Pool
	recorder *testutil.Recorder
	log      *testutil.Log
	machine  *machine
	commands *commands.Service
	sessions *sessions.Service
	projects *projects.Service

	mu  sync.Mutex
	now time.Time
}

func newSite(t *testing.T) *site {
	t.Helper()
	pool := testutil.NewDB(t)
	return newSiteOn(t, pool, pool, commands.Options{}, sessions.Options{})
}

// newSiteOn gives the server a pool of its own.
func newSiteOn(t *testing.T, pool, server *pgxpool.Pool, c commands.Options, o sessions.Options) *site {
	t.Helper()
	s := &site{
		Console: testutil.NewConsole(t, pool), t: t, pool: pool, log: testutil.CaptureLog(t), recorder: testutil.NewRecorder(t),
		now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
	}
	s.machine = &machine{s: s, id: ids.New(), connected: true, answer: resolve}
	st := store.New(server, s.recorder)
	s.commands = commands.New(st, s.machine, s.clock, c)
	s.sessions = sessions.New(st, s.commands, s.clock, o)
	s.projects = projects.New(st, s.commands, s.sessions, s.clock)
	r := chi.NewRouter()
	once := idempotency.New(st, s.clock).Wrap
	s.projects.Routes(r, once)
	s.sessions.Routes(r, once)
	s.Page = testutil.NewPage(t, r)
	s.addMachine(s.machine.id)
	t.Cleanup(func() {
		s.machine.working.Wait()
		assert.NotContains(t, s.log.String(), "secret")
	})
	return s
}

func (s *site) clock() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = s.now.Add(time.Millisecond) // so that whatever is created has an order
	return s.now
}

func (s *site) addMachine(id string) {
	s.t.Helper()
	s.Execute(`INSERT INTO machine (id, name, credential_hash, created_at) VALUES ($1, 'm', 'hash', now())`, id)
}

func (s *site) add(path string, options ...testutil.RequestOption) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.Send("POST", "/machines/"+s.machine.id+"/projects", encoded(map[string]string{"path": path}), options...)
}

// project adds one that has to succeed.
func (s *site) project(path string) protocol.Project {
	s.t.Helper()
	return testutil.Decode[protocol.Project](s.t, s.add(path))
}

func (s *site) list() []protocol.Project {
	s.t.Helper()
	return testutil.Decode[protocol.ProjectList](s.t, s.Send("GET", "/machines/"+s.machine.id+"/projects", "")).Items
}

func TestAdd_TheMachineChecksTheDirectory(t *testing.T) {
	s := newSite(t)
	assert.JSONEq(t, `{"items":[]}`, s.Send("GET", "/machines/"+s.machine.id+"/projects", "").Body.String())

	const typed = "/link/../a secret/ \U0001F642//"
	first := s.project(typed)
	assert.True(t, ids.Valid(first.ID))
	assert.Equal(t, protocol.Project{ID: first.ID, MachineID: s.machine.id, Path: "/secret/target", Name: "target"}, first)
	params := s.machine.params(protocol.CommandKindCheckDir)
	require.Len(t, params, 1)
	assert.JSONEq(t, encoded(protocol.CheckDirParams{Path: typed}), params[0], "exactly as it was typed")

	second := testutil.Decode[protocol.Project](t, s.Send("POST", "/machines/"+s.machine.id+"/projects", `{"path":"/secret/a","name":"  my secret "}`))
	assert.Equal(t, "my secret", second.Name)
	assert.Equal(t, []protocol.Project{first, second}, s.list(), "the oldest first")
	assert.Equal(t, second, testutil.Decode[protocol.Project](t, s.Send("GET", "/projects/"+second.ID, "")))
}

func TestAdd_DefaultName(t *testing.T) {
	s := newSite(t)
	for path, want := range map[string]string{
		"/":                              "/",
		"/secret/my-app":                 "my-app",
		"/secret/ 我的 项目 ":                "我的 项目",
		"/secret/a\x1bb":                 "ab",
		"/secret/\x1b":                   "/secret/\x1b",
		"/s/" + strings.Repeat("机", 300): strings.Repeat("机", 200),
	} {
		project := s.project(path)
		assert.Equal(t, want, project.Name, "%q", path)
		assert.Equal(t, path, project.Path)
	}
}

func TestAdd_InvalidRequest_IsNotForTheMachine(t *testing.T) {
	s := newSite(t)
	longest := "/" + strings.Repeat("机", 1365)
	require.Len(t, longest, 4096)
	assert.Equal(t, longest, s.project(longest).Path)
	for _, body := range []string{
		``, `{}`, `{"path":""}`, `{"path":1}`,
		encoded(map[string]string{"path": longest + "x"}),
		`{"path":"/secret\u0000/a"}`, `{"path":"\u0000"}`, `{"path":"/a\u0000","Path":"/a"}`,
		`{"path":"/a","name":""}`, `{"path":"/a","name":"  "}`, `{"path":"/a","name":"a\nb"}`,
		encoded(map[string]string{"path": "/a", "name": strings.Repeat("x", 201)}),
	} {
		testutil.RequireError(t, s.Send("POST", "/machines/"+s.machine.id+"/projects", body), 400, protocol.ErrorCodeInvalidRequest)
	}
	testutil.RequireError(t, s.add("/a", func(r *http.Request) { r.Header.Del("Idempotency-Key") }), 400, protocol.ErrorCodeInvalidRequest)
	assert.Len(t, s.machine.params(protocol.CommandKindCheckDir), 1)
	assert.Len(t, s.list(), 1)
}

func TestAdd_WhatTheMachineHasAgainstTheDirectory_IsPassedOn(t *testing.T) {
	s := newSite(t)
	for _, code := range []protocol.ErrorCode{
		protocol.ErrorCodeDirNotFound, protocol.ErrorCodeDirNotADirectory, protocol.ErrorCodeDirNotAllowed,
		protocol.ErrorCodeDirNotResponding,
	} {
		s.machine.set(func() {
			s.machine.answer = func(*protocol.Command) (string, *protocol.ErrorDetail) {
				return "", &protocol.ErrorDetail{Code: code, Message: "a secret reason"}
			}
		})
		res := s.add("/secret/a")
		testutil.RequireError(t, res, 422, code)
		assert.Contains(t, res.Body.String(), "a secret reason")
	}
	assert.Empty(t, s.list())
	s.machine.set(func() { s.machine.connected = false })
	testutil.RequireError(t, s.add("/secret/a"), 409, protocol.ErrorCodeMachineOffline)
}

func TestAdd_SameDirectoryAgain_IsADuplicate(t *testing.T) {
	s := newSite(t)
	first := s.project("/link/1")
	testutil.RequireError(t, s.add("/link/2"), 409, protocol.ErrorCodeDirDuplicate)
	assert.Equal(t, []protocol.Project{first}, s.list())

	// Another machine can have a directory with the same path.
	other := s.machine.id
	s.machine.set(func() { s.machine.id = ids.New() })
	s.addMachine(s.machine.id)
	assert.Equal(t, first.Path, s.project("/link/2").Path)

	// The page repeats a request of which it has not got the answer.
	created := s.add("/a", testutil.WithKey("k"))
	require.Equal(t, http.StatusCreated, created.Code)
	assert.Equal(t, created.Body.String(), s.add("/a", testutil.WithKey("k")).Body.String())
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM project WHERE machine_id = $1`, other))
	assert.Len(t, s.list(), 2)
}

func TestAdd_SameDirectoryManyTimesAtOnce_OneIsAdded(t *testing.T) {
	s := newSite(t)
	all := make([]*httptest.ResponseRecorder, 20)
	var adding sync.WaitGroup
	for i := range all {
		adding.Go(func() { all[i] = s.add(fmt.Sprint("/link/", i)) })
	}
	adding.Wait()
	added := 0
	for _, res := range all {
		if res.Code == http.StatusCreated {
			added++
			continue
		}
		testutil.RequireError(t, res, 409, protocol.ErrorCodeDirDuplicate)
	}
	assert.Equal(t, 1, added)
	assert.Len(t, s.list(), 1)
}

func TestAdd_NoSuchMachine(t *testing.T) {
	s := newSite(t)
	for _, id := range []string{ids.New(), "x", "%00"} {
		testutil.RequireError(t, s.Send("GET", "/machines/"+id+"/projects", ""), 404, protocol.ErrorCodeMachineNotFound)
		testutil.RequireError(t, s.Send("POST", "/machines/"+id+"/projects", `{"path":"/a"}`), 404, protocol.ErrorCodeMachineNotFound)
	}
}

// Deleting a long history takes minutes, for which nobody may wait.
func TestAdd_MachineOrProjectIsBeingDeleted_IsAnsweredAtOnce(t *testing.T) {
	for name, tt := range map[string]struct {
		before, during string // before the request, and once the machine has checked the directory
		deletion       string
		status         int
		code           protocol.ErrorCode
	}{
		"machine":                {`UPDATE machine SET credential_hash = ''`, ``, `DELETE FROM machine`, 404, protocol.ErrorCodeMachineNotFound},
		"machine, meanwhile":     {``, `UPDATE machine SET credential_hash = ''`, `DELETE FROM machine`, 404, protocol.ErrorCodeMachineNotFound},
		"project with this path": {``, ``, `DELETE FROM project`, 409, protocol.ErrorCodeDirDuplicate},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t)
			s.project("/link")
			s.Execute(tt.before)
			var release func()
			if tt.during == "" {
				release = s.Lock(tt.deletion)
			} else {
				s.machine.onAck = func() {
					s.Execute(tt.during)
					release = s.Lock(tt.deletion)
				}
			}
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			testutil.RequireError(t, s.add("/link", testutil.Until(ctx)), tt.status, tt.code)
			assert.NoError(t, ctx.Err(), "it has waited")
			release()
		})
	}
}

func TestRename(t *testing.T) {
	s := newSite(t)
	project := s.project("/a")
	rename := func(id, name string) *httptest.ResponseRecorder {
		return s.Send("PATCH", "/projects/"+id, encoded(protocol.RenameRequest{Name: name}))
	}
	project.Name = "a secret 名字"
	assert.Equal(t, project, testutil.Decode[protocol.Project](t, rename(project.ID, "  a secret 名字 ")))
	for _, name := range []string{"", " ", "a\nb", strings.Repeat("x", 201)} {
		testutil.RequireError(t, rename(project.ID, name), 400, protocol.ErrorCodeInvalidRequest)
	}
	assert.Equal(t, []protocol.Project{project}, s.list())
}

func TestRoutes_NoSuchProject(t *testing.T) {
	s := newSite(t)
	for _, id := range []string{ids.New(), s.machine.id, "x", "%00"} {
		testutil.RequireError(t, s.Send("GET", "/projects/"+id, ""), 404, protocol.ErrorCodeProjectNotFound)
		testutil.RequireError(t, s.Send("PATCH", "/projects/"+id, `{"name":"n"}`), 404, protocol.ErrorCodeProjectNotFound)
		testutil.RequireError(t, s.Send("DELETE", "/projects/"+id, ""), 404, protocol.ErrorCodeProjectNotFound)
		testutil.RequireError(t, s.Send("GET", "/projects/"+id+"/options?agent=codex", ""), 404, protocol.ErrorCodeProjectNotFound)
	}
	assert.Empty(t, s.machine.params(protocol.CommandKindListOptions))
}

func TestRoutes_DatabaseFails_IsNotNotFound(t *testing.T) {
	s := newSite(t)
	project := s.project("/a")
	s.Execute(`ALTER TABLE project RENAME TO gone`)
	testutil.RequireError(t, s.Send("GET", "/machines/"+s.machine.id+"/projects", ""), 500, protocol.ErrorCodeInternal)
	testutil.RequireError(t, s.add("/b"), 500, protocol.ErrorCodeInternal)
	testutil.RequireError(t, s.Send("GET", "/projects/"+project.ID, ""), 500, protocol.ErrorCodeInternal)
	testutil.RequireError(t, s.Send("PATCH", "/projects/"+project.ID, `{"name":"n"}`), 500, protocol.ErrorCodeInternal)
	testutil.RequireError(t, s.Send("DELETE", "/projects/"+project.ID, ""), 500, protocol.ErrorCodeInternal)
	testutil.RequireError(t, s.Send("GET", "/projects/"+project.ID+"/options?agent=codex", ""), 500, protocol.ErrorCodeInternal)
}

// The pages have no limit for this request, as the machine may take its time.
func TestOptions_TheDatabaseDoesNotAnswer_AreGivenUp(t *testing.T) {
	pool := testutil.NewDB(t)
	var line testutil.Line
	s := newSiteOn(t, pool, line.Pool(t, pool, 2), commands.Options{}, sessions.Options{})
	project := s.project("/a")
	s.projects.SetTimeout(50 * time.Millisecond)
	line.Hold()
	defer line.Release()
	answer := s.Sending("GET", "/projects/"+project.ID+"/options?agent=codex", "")
	testutil.RequireError(t, testutil.Receive(t, "the options", answer), 500, protocol.ErrorCodeInternal)
}

func TestOptions_AreWhatTheAgentSaysNow(t *testing.T) {
	s := newSite(t)
	project := s.project("/secret/a")
	const offered = `{"model":{"current":"m","choices":[{"value":"m","label":"M"},{"value":"n","label":"N"}]},"mode":{"current":"x","choices":[{"value":"x","label":"X"}]},"effort":null}`
	s.machine.set(func() {
		s.machine.answer = func(*protocol.Command) (string, *protocol.ErrorDetail) { return `{"options":` + offered + `}`, nil }
	})
	for range 2 {
		assert.JSONEq(t, offered, s.Send("GET", "/projects/"+project.ID+"/options?agent=codex", "").Body.String())
	}
	params := s.machine.params(protocol.CommandKindListOptions)
	require.Len(t, params, 2, "nothing is kept")
	assert.JSONEq(t, `{"agent":"codex","cwd":"/secret/a"}`, params[0])

	for _, query := range []string{"?agent=other", "?agent=", "?", "?agent=%00"} {
		testutil.RequireError(t, s.Send("GET", "/projects/"+project.ID+"/options"+query, ""), 400, protocol.ErrorCodeInvalidRequest)
	}
	assert.Len(t, s.machine.params(protocol.CommandKindListOptions), 2)

	s.machine.set(func() {
		s.machine.answer = func(*protocol.Command) (string, *protocol.ErrorDetail) {
			return "", &protocol.ErrorDetail{Code: protocol.ErrorCodeAgentNotSignedIn, Message: "a secret reason"}
		}
	})
	testutil.RequireError(t, s.Send("GET", "/projects/"+project.ID+"/options?agent=codex", ""), 422, protocol.ErrorCodeAgentNotSignedIn)
	s.machine.set(func() { s.machine.connected = false })
	testutil.RequireError(t, s.Send("GET", "/projects/"+project.ID+"/options?agent=codex", ""), 409, protocol.ErrorCodeMachineOffline)
}
