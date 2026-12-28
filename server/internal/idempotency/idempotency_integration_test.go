//go:build integration

package idempotency_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/idempotency"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const timeout = 20 * time.Second // ends a test that would otherwise hang

// site is a server with one route behind Wrap, which does what the test says.
type site struct {
	t       *testing.T
	pool    *pgxpool.Pool
	handler http.Handler

	mu    sync.Mutex
	now   time.Time
	calls int
	serve http.HandlerFunc
}

func newSite(t *testing.T, serve http.HandlerFunc) *site {
	t.Helper()
	testutil.CaptureLog(t)
	s := &site{t: t, pool: testutil.NewDB(t), now: time.Date(2026, 1, 2, 3, 4, 5, 6789, time.UTC), serve: serve}
	s.restart()
	return s
}

// restart replaces the server by a new one with the same database. Requests that
// the old one is still working on go on there.
func (s *site) restart() {
	st := store.New(s.pool, testutil.NewRecorder(s.t))
	wrapped := idempotency.New(st, s.clock).Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.calls++
		serve := s.serve
		s.mu.Unlock()
		serve(w, r)
	}))
	s.handler = httpx.Recover(wrapped)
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

// does changes what the route does from the next request on.
func (s *site) does(serve http.HandlerFunc) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.serve = serve
}

func (s *site) called() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls
}

func (s *site) stored() (n int) {
	s.t.Helper()
	require.NoError(s.t, s.pool.QueryRow(context.Background(), `SELECT count(*) FROM idempotency_key`).Scan(&n))
	return n
}

func (s *site) execute(sql string) {
	s.t.Helper()
	_, err := s.pool.Exec(context.Background(), sql)
	require.NoError(s.t, err)
}

func (s *site) send(ctx context.Context, key, method, path, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
	r.Header.Set("Idempotency-Key", key)
	res := httptest.NewRecorder()
	s.handler.ServeHTTP(res, r)
	return res
}

func (s *site) post(key, body string) *httptest.ResponseRecorder {
	return s.send(context.Background(), key, "POST", "/things", body)
}

// begin sends a request in the background.
func (s *site) begin(ctx context.Context, key, body string) <-chan *httptest.ResponseRecorder {
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- s.send(ctx, key, "POST", "/things", body) }()
	return done
}

func requireError(t *testing.T, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	assert.NoError(t, protocol.Validate("ErrorBody", res.Body.Bytes()))
	var body protocol.ErrorBody
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	assert.Equal(t, code, body.Error.Code)
}

// echo answers with the number of the call and what it was sent.
func echo(s **site) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		assert.NoError((*s).t, err)
		http.SetCookie(w, &http.Cookie{Name: "a", Value: "b"})
		httpx.WriteJSON(w, http.StatusCreated, map[string]any{"call": (*s).called(), "body": string(body)})
	}
}

func newEcho(t *testing.T) *site {
	var s *site
	s = newSite(t, echo(&s))
	return s
}

// gate is a handler that waits until it is opened.
type gate struct {
	entered chan context.Context // the contexts of the requests
	open    chan struct{}
	then    http.HandlerFunc
}

func newGate(then http.HandlerFunc) *gate {
	return &gate{entered: make(chan context.Context, 100), open: make(chan struct{}), then: then}
}

func (g *gate) serve(w http.ResponseWriter, r *http.Request) {
	g.entered <- r.Context()
	select {
	case <-g.open:
		g.then(w, r)
	case <-time.After(timeout): // so that a request that should not have come here fails, rather than hangs
		http.Error(w, "the gate was not opened", http.StatusGatewayTimeout)
	}
}

func status(code int, body any) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) { httpx.WriteJSON(w, code, body) }
}

func receive[T any](t *testing.T, what string, from <-chan T) T {
	t.Helper()
	select {
	case value := <-from:
		return value
	case <-time.After(timeout):
		t.Fatalf("%s: not in time", what)
		panic("unreachable")
	}
}

// mustWait ends the test if done is ready soon. Code that waits as it should never
// makes this fail; code that does not is very likely to be done by then.
func mustWait[T any](t *testing.T, done <-chan T) {
	t.Helper()
	select {
	case <-done:
		t.Fatal("did not wait")
	case <-time.After(200 * time.Millisecond):
	}
}

func TestWrap_WithoutAUsableKey_IsRefused(t *testing.T) {
	s := newEcho(t)
	for name, keys := range map[string][]string{
		"none": nil, "empty": {""}, "too long": {strings.Repeat("k", 129)}, "space": {"a b"},
		"control character": {"a\tb"}, "not ASCII": {"ключ"}, "two": {"a", "b"}, "DEL": {"a\x7f"},
	} {
		r := httptest.NewRequest("POST", "/things", nil)
		r.Header["Idempotency-Key"] = keys
		res := httptest.NewRecorder()
		s.handler.ServeHTTP(res, r)
		requireError(t, res, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
		assert.Zero(t, s.called(), name)
	}
	assert.Zero(t, s.stored())
	for _, key := range []string{"k", strings.Repeat("~", 128), "!"} {
		assert.Equal(t, http.StatusCreated, s.post(key, "").Code, key)
	}
}

func TestWrap_Repeated_AnswersAsTheFirstTime(t *testing.T) {
	s := newEcho(t)
	first := s.post("k", "x")
	require.Equal(t, http.StatusCreated, first.Code)
	assert.JSONEq(t, `{"call":1,"body":"x"}`, first.Body.String())
	assert.NotEmpty(t, first.Header().Get("Set-Cookie"))

	repeat := func() {
		t.Helper()
		again := s.post("k", "x")
		assert.Equal(t, first.Code, again.Code)
		assert.Equal(t, first.Body.Bytes(), again.Body.Bytes())
		assert.Equal(t, "application/json", again.Header().Get("Content-Type"))
		assert.Equal(t, "no-store", again.Header().Get("Cache-Control"))
		assert.Empty(t, again.Header().Get("Set-Cookie"))
		assert.Equal(t, 1, s.called())
	}
	repeat()
	s.restart()
	repeat()
	assert.JSONEq(t, `{"call":2,"body":"x"}`, s.post("other", "x").Body.String())
}

func TestWrap_TwentyAtOnce_AreCarriedOutOnce(t *testing.T) {
	s := newEcho(t)
	g := newGate(echo(&s))
	s.does(g.serve)
	var all []<-chan *httptest.ResponseRecorder
	for range 20 {
		all = append(all, s.begin(t.Context(), "k", "x"))
	}
	receive(t, "the first", g.entered)
	for _, one := range all {
		select {
		case <-one:
			t.Fatal("answered before the first")
		default:
		}
	}
	close(g.open)
	for _, one := range all {
		res := receive(t, "an answer", one)
		assert.Equal(t, http.StatusCreated, res.Code)
		assert.JSONEq(t, `{"call":1,"body":"x"}`, res.Body.String())
	}
	assert.Equal(t, 1, s.called())
}

func TestWrap_OtherRequestWithTheSameKey_IsRefused(t *testing.T) {
	s := newEcho(t)
	g := newGate(echo(&s))
	s.does(g.serve)
	refused := func() {
		t.Helper()
		ctx := context.Background()
		for _, res := range []*httptest.ResponseRecorder{
			s.post("k", "y"), s.send(ctx, "k", "PUT", "/things", "x"),
			s.send(ctx, "k", "POST", "/other", "x"), s.send(ctx, "k", "POST", "/thing", "s\nx"),
		} {
			requireError(t, res, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
		}
		assert.Equal(t, 1, s.called())
	}
	first := s.begin(t.Context(), "k", "x")
	receive(t, "the first", g.entered)
	refused() // at once
	close(g.open)
	receive(t, "the answer", first)
	refused()
	s.restart()
	refused()
}

func TestWrap_EveryAnswerBut500_IsKept(t *testing.T) {
	s := newEcho(t)
	for _, code := range []int{200, 202, 400, 404, 409, 422, 429, 501, 504} {
		key := strconv.Itoa(code)
		s.does(status(code, "first"))
		s.post(key, "")
		s.does(status(http.StatusOK, "second"))
		res := s.post(key, "")
		assert.Equal(t, code, res.Code)
		assert.JSONEq(t, `"first"`, res.Body.String())
	}
	s.does(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	for range 2 {
		res := s.post("empty", "")
		assert.Equal(t, http.StatusNoContent, res.Code)
		assert.Empty(t, res.Body.String())
		assert.Empty(t, res.Header().Get("Content-Type"))
	}
	s.does(func(http.ResponseWriter, *http.Request) {})
	assert.Equal(t, http.StatusOK, s.post("silent", "").Code)
}

func TestWrap_After500_CanBeTriedAgain(t *testing.T) {
	s := newEcho(t)
	for name, fails := range map[string]http.HandlerFunc{
		"answer": status(http.StatusInternalServerError, protocol.ErrorBody{Error: protocol.ErrorDetail{Code: "internal"}}),
		"panic":  func(http.ResponseWriter, *http.Request) { panic("oops") },
	} {
		g := newGate(fails)
		s.does(g.serve)
		calls := s.called()
		first := s.begin(t.Context(), name, "x")
		receive(t, "the first", g.entered)
		second := s.begin(t.Context(), name, "x")
		mustWait(t, second)
		close(g.open)
		requireError(t, receive(t, "the first answer", first), http.StatusInternalServerError, protocol.ErrorCodeInternal)
		requireError(t, receive(t, "the second answer", second), http.StatusInternalServerError, protocol.ErrorCodeInternal)
		assert.Equal(t, calls+1, s.called(), "it was repeated before it had failed")

		s.does(status(http.StatusOK, "good"))
		assert.Equal(t, http.StatusOK, s.post(name, "x").Code, name)
		s.does(fails)
		assert.Equal(t, http.StatusOK, s.post(name, "x").Code, name)
	}
}

func TestWrap_ClientGoesAway_IsFinishedAndAnsweredLater(t *testing.T) {
	s := newEcho(t)
	g := newGate(status(http.StatusCreated, "made"))
	s.does(g.serve)
	ctx, leave := context.WithCancel(t.Context())
	first := s.begin(ctx, "k", "x")
	working := receive(t, "the first", g.entered)
	leave()
	assert.NoError(t, working.Err(), "the work must not notice")
	_, limited := working.Deadline()
	assert.False(t, limited)

	during := s.begin(t.Context(), "k", "x")
	mustWait(t, during)
	close(g.open)
	receive(t, "the end of the first", first)
	for _, res := range []*httptest.ResponseRecorder{receive(t, "the repeated one", during), s.post("k", "x")} {
		assert.Equal(t, http.StatusCreated, res.Code)
		assert.JSONEq(t, `"made"`, res.Body.String())
	}
	assert.Equal(t, 1, s.called())
}

func TestWrap_ClientGoesAwayWhileItWaitsForTheFirst_WaitsNoLonger(t *testing.T) {
	s := newEcho(t)
	g := newGate(status(http.StatusCreated, "made"))
	s.does(g.serve)
	first := s.begin(t.Context(), "k", "x")
	receive(t, "the first", g.entered)
	ctx, leave := context.WithCancel(t.Context())
	second := s.begin(ctx, "k", "x")
	mustWait(t, second)
	leave()
	receive(t, "the second", second)
	close(g.open)
	assert.Equal(t, http.StatusCreated, receive(t, "the first answer", first).Code)
}

// What has become of the first request nobody knows.
func TestWrap_ServerStoppedBeforeItAnswered_IsUnknown(t *testing.T) {
	s := newEcho(t)
	g := newGate(status(http.StatusCreated, "made"))
	s.does(g.serve)
	first := s.begin(t.Context(), "k", "x")
	receive(t, "the first", g.entered)
	s.restart()
	s.does(status(http.StatusCreated, "made twice"))
	for range 2 {
		requireError(t, s.post("k", "x"), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	}
	requireError(t, s.post("k", "y"), http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
	assert.Equal(t, 1, s.called())
	close(g.open)
	receive(t, "the first answer", first)
}

func TestWrap_KeysAreForgottenAfterADay(t *testing.T) {
	s := newEcho(t)
	first := s.post("k", "x").Body.String()
	s.pass(24*time.Hour - time.Millisecond)
	s.post("other", "x")
	assert.Equal(t, first, s.post("k", "x").Body.String())
	assert.Equal(t, 2, s.stored())
	s.pass(time.Millisecond)
	assert.JSONEq(t, `{"call":3,"body":"y"}`, s.post("k", "y").Body.String())
	assert.Equal(t, 2, s.stored())
	s.pass(48 * time.Hour)
	s.post("third", "x")
	assert.Equal(t, 1, s.stored())
}

func TestWrap_BodyTooLarge_IsRefused(t *testing.T) {
	s := newEcho(t)
	requireError(t, s.post("k", strings.Repeat("x", 1<<20+1)), http.StatusRequestEntityTooLarge, protocol.ErrorCodeInvalidRequest)
	assert.Zero(t, s.called())
	assert.Zero(t, s.stored())
}

const fault = `CREATE FUNCTION broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'broken'; END $$;
	CREATE TRIGGER broken BEFORE `

func TestWrap_KeyCannotBeStored_NothingIsCarriedOut(t *testing.T) {
	s := newEcho(t)
	s.execute(fault + `INSERT ON idempotency_key FOR EACH ROW EXECUTE FUNCTION broken()`)
	requireError(t, s.post("k", "x"), http.StatusInternalServerError, protocol.ErrorCodeInternal)
	assert.Zero(t, s.called())
	s.execute(`DROP TRIGGER broken ON idempotency_key`)
	assert.Equal(t, http.StatusCreated, s.post("k", "x").Code)
}

func TestWrap_AnswerCannotBeStored_IsGivenButNotRepeated(t *testing.T) {
	s := newEcho(t)
	s.execute(fault + `UPDATE ON idempotency_key FOR EACH ROW EXECUTE FUNCTION broken()`)
	assert.Equal(t, http.StatusCreated, s.post("k", "x").Code)
	requireError(t, s.post("k", "x"), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, 1, s.called())
}
