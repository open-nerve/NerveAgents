//go:build integration

package sessions_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// This file is the web page: requests, and what holds for all of them.

// path is a path of the session.
func (s *site) path(rest string) string { return "/sessions/" + s.session + rest }

func (s *site) get() protocol.Session {
	s.t.Helper()
	return testutil.Decode[protocol.Session](s.t, s.Send("GET", s.path(""), ""))
}

func (s *site) say(text string, options ...testutil.RequestOption) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.Send("POST", s.path("/prompt"), encoded(protocol.PromptRequest{Text: text}), options...)
}

// said is say for a prompt that has to succeed. It returns the command as the machine
// has got it.
func (s *site) said(text string) (protocol.PromptResponse, protocol.PromptParams) {
	s.t.Helper()
	response := testutil.Decode[protocol.PromptResponse](s.t, s.say(text))
	return response, paramsOf[protocol.PromptParams](s, response.CommandID)
}

// paramsOf returns the parameters of a command that the machine has got once.
func paramsOf[T any](s *site, commandID string) T {
	s.t.Helper()
	require.Equal(s.t, 1, s.machine.times(commandID))
	s.machine.mu.Lock()
	defer s.machine.mu.Unlock()
	var params T
	for _, c := range s.machine.sent {
		if c.CommandID == commandID {
			require.NoError(s.t, json.Unmarshal(c.Params, &params))
		}
	}
	return params
}

// atOnce runs fn n times at the same time.
func atOnce(n int, fn func(i int)) {
	var all sync.WaitGroup
	start := make(chan struct{})
	for i := range n {
		all.Go(func() {
			<-start
			fn(i)
		})
	}
	close(start)
	all.Wait()
}

// count returns how many of the answers have this status.
func count(all []*httptest.ResponseRecorder, status int) (n int) {
	for _, res := range all {
		if res.Code == status {
			n++
		}
	}
	return n
}

// content returns all that is stored of the sessions and the commands.
func (s *site) content() string {
	s.t.Helper()
	return s.Text(`SELECT jsonb_build_object(
		'sessions', (SELECT jsonb_agg(x ORDER BY id) FROM session x),
		'turns', (SELECT jsonb_agg(x ORDER BY id) FROM turn x),
		'records', (SELECT jsonb_agg(x ORDER BY id) FROM record x),
		'approvals', (SELECT jsonb_agg(x ORDER BY record_id) FROM approval x),
		'commands', (SELECT jsonb_agg(x ORDER BY id) FROM command x),
		'tombstones', (SELECT jsonb_agg(x ORDER BY session_id) FROM session_tombstone x))::text`)
}

// changesNothing checks that fn neither stores anything nor tells anybody.
func (s *site) changesNothing(fn func()) {
	s.t.Helper()
	content, events := s.content(), len(s.recorder.Events())
	s.machine.mu.Lock()
	sent := len(s.machine.sent)
	s.machine.mu.Unlock()
	fn()
	assert.Equal(s.t, content, s.content())
	assert.Len(s.t, s.recorder.Events(), events)
	s.machine.mu.Lock()
	defer s.machine.mu.Unlock()
	assert.Len(s.t, s.machine.sent, sent)
}

type route struct{ method, path, body string }

// routesOfASession are all of them, with a request that is valid by itself.
var routesOfASession = []route{
	{"GET", "", ""},
	{"PATCH", "", `{"title":"t"}`},
	{"DELETE", "", ""},
	{"GET", "/records", ""},
	{"GET", "/records?after=1", ""},
	{"POST", "/prompt", `{"text":"t"}`},
	{"POST", "/cancel", ""},
	{"POST", "/approvals/a1/answer", `{"optionId":"yes"}`},
	{"POST", "/options", `{"option":"model","value":"v"}`},
}

// writesToASession are those that change something.
var writesToASession = slices.DeleteFunc(slices.Clone(routesOfASession), func(r route) bool { return r.method == "GET" })

// requireNotFound checks that all these routes answer with this code, that none of
// them waits, and that nothing happens.
func (s *site) requireNotFound(id string, routes []route, code protocol.ErrorCode) {
	s.t.Helper()
	s.changesNothing(func() {
		for _, r := range routes {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			testutil.RequireError(s.t, s.Send(r.method, "/sessions/"+id+r.path, r.body, testutil.Until(ctx)), 404, code)
			assert.NoError(s.t, ctx.Err(), "%s %s has waited", r.method, r.path)
			cancel()
		}
	})
}

// requireNoSession checks that no route knows the session.
func (s *site) requireNoSession(id string) {
	s.t.Helper()
	s.requireNotFound(id, routesOfASession, protocol.ErrorCodeSessionNotFound)
}

func TestRoutes_NoSuchSessionOrProject(t *testing.T) {
	s := newSite(t, sessions.Options{})
	for _, id := range []string{ids.New(), "x", "%00", "%FF", strings.ToUpper(s.session)} {
		s.requireNoSession(id)
		testutil.RequireError(t, s.Send("GET", "/projects/"+id+"/sessions", ""), 404, protocol.ErrorCodeProjectNotFound)
		testutil.RequireError(t, s.Send("POST", "/projects/"+id+"/sessions", `{"agent":"codex","options":{}}`), 404, protocol.ErrorCodeProjectNotFound)
	}
}

func TestRoutes_InvalidRequests(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.report(requested(1, s.startTurn(), "a1"))
	s.changesNothing(func() {
		for _, tt := range []struct{ method, path, body string }{
			{"PATCH", s.path(""), `{}`},
			{"PATCH", s.path(""), `{"title":""}`},
			{"PATCH", s.path(""), `{"title":"  "}`},
			{"PATCH", s.path(""), `{"title":"a\nb"}`},
			{"POST", s.path("/prompt"), ``},
			{"POST", s.path("/prompt"), `{"text":""}`},
			{"POST", s.path("/prompt"), `{"text":" \n\t　"}`},
			{"POST", s.path("/prompt"), `{"text":"\u0000"}`},
			{"POST", s.path("/approvals/a1/answer"), `{}`},
			{"POST", s.path("/approvals/a1/answer"), `{"optionId":""}`},
			{"POST", s.path("/options"), `{"option":"model"}`},
			{"POST", s.path("/options"), `{"option":"model","value":""}`},
			{"POST", s.path("/options"), `{"option":"colour","value":"red"}`},
			{"POST", "/projects/" + s.machine.id + "/sessions", `{"agent":"codex"}`},
			{"POST", "/projects/" + s.machine.id + "/sessions", `{"agent":"other","options":{}}`},
			{"POST", "/projects/" + s.machine.id + "/sessions", `{"agent":"codex","options":{"model":""}}`},
		} {
			res := s.Send(tt.method, tt.path, tt.body)
			assert.Equal(t, http.StatusBadRequest, res.Code, "%s %s %s: %s", tt.method, tt.path, tt.body, res.Body)
			assert.Contains(t, res.Body.String(), `"invalid_request"`)
		}
	})
}

// Whatever is a POST must not be carried out twice when the page repeats it.
func TestRoutes_EveryPostNeedsAKeyAndIsCarriedOutOnce(t *testing.T) {
	s := newSite(t, sessions.Options{})
	posts := map[string]string{"/projects/" + s.machine.id + "/sessions": `{"agent":"codex","options":{}}`}
	for _, route := range routesOfASession {
		if route.method == "POST" {
			posts[s.path(route.path)] = route.body
		}
	}
	s.changesNothing(func() {
		for path, body := range posts {
			testutil.RequireError(t, s.Send("POST", path, body, func(r *http.Request) { r.Header.Del("Idempotency-Key") }), 400, protocol.ErrorCodeInvalidRequest)
		}
	})

	first := s.say("a secret question", testutil.WithKey("k"))
	require.Equal(t, http.StatusAccepted, first.Code, first.Body.String())
	assert.Equal(t, first.Body.String(), s.say("a secret question", testutil.WithKey("k")).Body.String())
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM turn`))
	assert.Len(t, s.machine.commands(protocol.CommandKindPrompt), 1)
}

func TestRoutes_DatabaseFails_IsNotNotFound(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.Execute(`ALTER TABLE session RENAME TO gone`)
	for _, route := range routesOfASession {
		testutil.RequireError(t, s.Send(route.method, s.path(route.path), route.body), 500, protocol.ErrorCodeInternal)
	}
	testutil.RequireError(t, s.Send("GET", "/projects/"+s.machine.id+"/sessions", ""), 500, protocol.ErrorCodeInternal)
	testutil.RequireError(t, s.Send("POST", "/projects/"+s.machine.id+"/sessions", `{"agent":"codex","options":{}}`), 500, protocol.ErrorCodeInternal)
	s.Execute(`ALTER TABLE gone RENAME TO session`)
}

// A write that cannot go on must not keep the page waiting for ever.
func TestRoutes_RowIsHeld_IsGivenUp(t *testing.T) {
	s := newSite(t, sessions.Options{Timeout: 100 * time.Millisecond})
	release := s.Lock(`SELECT FROM session FOR UPDATE`)
	for _, route := range routesOfASession {
		if route.method != "GET" {
			testutil.RequireError(t, s.Send(route.method, s.path(route.path), route.body), 500, protocol.ErrorCodeInternal)
		}
	}
	release()
	assert.Equal(t, http.StatusOK, s.Send("GET", s.path(""), "").Code)
	testutil.Receive(t, "the end", s.Sending("DELETE", s.path(""), ""))
}

// Deleting a machine takes minutes, for which nobody may wait. If it fails, the
// machine can only be removed again.
func TestRoutes_MachineIsBeingRemoved_ItsSessionsTakeNoChanges(t *testing.T) {
	for name, deletion := range map[string]func(s *site) (release func()){
		"its data is being deleted":     func(s *site) func() { return s.Lock(`DELETE FROM machine`) },
		"its data could not be deleted": func(*site) func() { return func() {} },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			s.work()
			s.Execute(`UPDATE machine SET credential_hash = ''`)
			release := deletion(s)
			s.requireNotFound(s.session, writesToASession, protocol.ErrorCodeMachineNotFound)
			assert.Equal(t, http.StatusOK, s.Send("GET", s.path(""), "").Code)
			release()
		})
	}
}

// Otherwise a session could begin a turn although it is the next to go.
func TestRoutes_ProjectIsBeingRemoved_ItsSessionsCanOnlyBeRemoved(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	project := s.machine.id
	reopen := s.sessions.CloseProject(project)
	s.requireNotFound(s.session, slices.DeleteFunc(slices.Clone(writesToASession), func(r route) bool { return r.method == "DELETE" }),
		protocol.ErrorCodeProjectNotFound)
	reopen()
	assert.Equal(t, http.StatusOK, s.Send("PATCH", s.path(""), `{"title":"t"}`).Code, "the removal has failed")
	defer s.sessions.CloseProject(project)()
	assert.Equal(t, http.StatusNoContent, s.remove().Code)
}
