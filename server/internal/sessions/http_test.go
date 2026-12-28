//go:build integration

package sessions_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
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

type option func(*http.Request)

func until(ctx context.Context) option { return func(r *http.Request) { *r = *r.WithContext(ctx) } }

func withKey(key string) option {
	return func(r *http.Request) { r.Header.Set("Idempotency-Key", key) }
}

// answers is what each route says when it succeeds.
var answers = []struct {
	route      string // as a regular expression
	status     int
	definition string
}{
	{`GET /projects/[^/]+/sessions`, http.StatusOK, "SessionList"},
	{`POST /projects/[^/]+/sessions`, http.StatusCreated, "Session"},
	{`GET /sessions/[^/]+`, http.StatusOK, "Session"},
	{`PATCH /sessions/[^/]+`, http.StatusOK, "Session"},
	{`DELETE /sessions/[^/]+`, http.StatusNoContent, ""},
	{`GET /sessions/[^/]+/records(\?.*)?`, http.StatusOK, "RecordPage"},
	{`POST /sessions/[^/]+/prompt`, http.StatusAccepted, "PromptResponse"},
	{`POST /sessions/[^/]+/cancel`, http.StatusAccepted, "CommandAccepted"},
	{`POST /sessions/[^/]+/approvals/[^/]+/answer`, http.StatusAccepted, "CommandAccepted"},
	{`POST /sessions/[^/]+/options`, http.StatusOK, "Session"},
}

// send makes a request as the page does, a POST with a new key, and checks that the
// answer has the format of the protocol.
func (s *site) send(method, path, body string, options ...option) *httptest.ResponseRecorder {
	s.t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if method == "POST" {
		withKey(ids.New())(r)
	}
	for _, o := range options {
		o(r)
	}
	res := httptest.NewRecorder()
	s.handler.ServeHTTP(res, r)

	definition := "ErrorBody"
	if res.Code < 400 {
		for _, a := range answers {
			if regexp.MustCompile("^" + a.route + "$").MatchString(method + " " + path) {
				assert.Equal(s.t, a.status, res.Code, "%s %s", method, path)
				definition = a.definition
			}
		}
	}
	if definition == "" {
		assert.Empty(s.t, res.Body.String())
	} else {
		assert.NoError(s.t, protocol.Validate(definition, res.Body.Bytes()), "%s %s: %s", method, path, res.Body)
	}
	return res
}

// sending is send for a request that has to wait.
func (s *site) sending(method, path, body string, options ...option) <-chan *httptest.ResponseRecorder {
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- s.send(method, path, body, options...) }()
	return done
}

// decode returns the body of an answer that has to be a success.
func decode[T any](t *testing.T, res *httptest.ResponseRecorder) T {
	t.Helper()
	require.Less(t, res.Code, 400, res.Body.String())
	var body T
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	return body
}

func requireError(t *testing.T, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	var body protocol.ErrorBody
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	require.Equal(t, code, body.Error.Code)
}

// path is a path of the session.
func (s *site) path(rest string) string { return "/sessions/" + s.session + rest }

func (s *site) get() protocol.Session {
	s.t.Helper()
	return decode[protocol.Session](s.t, s.send("GET", s.path(""), ""))
}

func (s *site) say(text string, options ...option) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.send("POST", s.path("/prompt"), encoded(protocol.PromptRequest{Text: text}), options...)
}

// said is say for a prompt that has to succeed. It returns the command as the machine
// has got it.
func (s *site) said(text string) (protocol.PromptResponse, protocol.PromptParams) {
	s.t.Helper()
	response := decode[protocol.PromptResponse](s.t, s.say(text))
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
	return s.text(`SELECT jsonb_build_object(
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

// waitFor returns once the query answers true. It can be called from any goroutine.
func (s *site) waitFor(query string, args ...any) {
	s.t.Helper()
	assert.Eventually(s.t, func() (yes bool) {
		return s.pool.QueryRow(context.Background(), query, args...).Scan(&yes) == nil && yes
	}, timeout, time.Millisecond, query)
}

// blocked tells whether somebody waits for a lock of the database.
const blocked = `SELECT EXISTS (SELECT FROM pg_stat_activity
	WHERE datname = current_database() AND wait_event_type = 'Lock')`

// lock keeps whoever wants the rows that the query locks waiting until release.
func (s *site) lock(query string, args ...any) (release func()) {
	s.t.Helper()
	tx, err := s.pool.Begin(s.t.Context())
	require.NoError(s.t, err)
	s.t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	_, err = tx.Exec(s.t.Context(), query, args...)
	require.NoError(s.t, err)
	return func() {
		s.t.Helper()
		require.NoError(s.t, tx.Commit(s.t.Context()))
	}
}

// routesOfASession are all of them, with a request that is valid by itself.
var routesOfASession = []struct{ method, path, body string }{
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

// requireNoSession checks that no route knows the session, and that none waits.
func (s *site) requireNoSession(id string) {
	s.t.Helper()
	s.changesNothing(func() {
		for _, route := range routesOfASession {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			requireError(s.t, s.send(route.method, "/sessions/"+id+route.path, route.body, until(ctx)), 404, protocol.ErrorCodeSessionNotFound)
			assert.NoError(s.t, ctx.Err(), "%s %s has waited", route.method, route.path)
			cancel()
		}
	})
}

func TestRoutes_NoSuchSessionOrProject(t *testing.T) {
	s := newSite(t, sessions.Options{})
	for _, id := range []string{ids.New(), "x", "%00", "%FF", strings.ToUpper(s.session)} {
		s.requireNoSession(id)
		requireError(t, s.send("GET", "/projects/"+id+"/sessions", ""), 404, protocol.ErrorCodeProjectNotFound)
		requireError(t, s.send("POST", "/projects/"+id+"/sessions", `{"agent":"codex","options":{}}`), 404, protocol.ErrorCodeProjectNotFound)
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
			res := s.send(tt.method, tt.path, tt.body)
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
			requireError(t, s.send("POST", path, body, func(r *http.Request) { r.Header.Del("Idempotency-Key") }), 400, protocol.ErrorCodeInvalidRequest)
		}
	})

	first := s.say("a secret question", withKey("k"))
	require.Equal(t, http.StatusAccepted, first.Code, first.Body.String())
	assert.Equal(t, first.Body.String(), s.say("a secret question", withKey("k")).Body.String())
	assert.Equal(t, 1, s.number(`SELECT count(*) FROM turn`))
	assert.Len(t, s.machine.commands(protocol.CommandKindPrompt), 1)
}

func TestRoutes_DatabaseFails_IsNotNotFound(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.execute(`ALTER TABLE session RENAME TO gone`)
	for _, route := range routesOfASession {
		requireError(t, s.send(route.method, s.path(route.path), route.body), 500, protocol.ErrorCodeInternal)
	}
	requireError(t, s.send("GET", "/projects/"+s.machine.id+"/sessions", ""), 500, protocol.ErrorCodeInternal)
	requireError(t, s.send("POST", "/projects/"+s.machine.id+"/sessions", `{"agent":"codex","options":{}}`), 500, protocol.ErrorCodeInternal)
	s.execute(`ALTER TABLE gone RENAME TO session`)
}

// A write that cannot go on must not keep the page waiting for ever.
func TestRoutes_RowIsHeld_IsGivenUp(t *testing.T) {
	s := newSite(t, sessions.Options{Timeout: 100 * time.Millisecond})
	release := s.lock(`SELECT FROM session FOR UPDATE`)
	for _, route := range routesOfASession {
		if route.method != "GET" {
			requireError(t, s.send(route.method, s.path(route.path), route.body), 500, protocol.ErrorCodeInternal)
		}
	}
	release()
	assert.Equal(t, http.StatusOK, s.send("GET", s.path(""), "").Code)
	testutil.Receive(t, "the end", s.sending("DELETE", s.path(""), ""))
}
