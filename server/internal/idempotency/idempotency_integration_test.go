//go:build integration

package idempotency_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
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

// site is a server with every path behind Wrap, which does what the test says. Paths
// like /sessions/{id} are about a session.
type site struct {
	*testutil.Console

	t       *testing.T
	pool    *pgxpool.Pool
	log     *testutil.Log
	service *idempotency.Service
	handler http.Handler

	mu    sync.Mutex
	now   time.Time
	tick  func() // or nil; called whenever the server looks at the clock
	calls int
	serve http.HandlerFunc
}

func newSite(t *testing.T, serve http.HandlerFunc) *site {
	t.Helper()
	pool := testutil.NewDB(t)
	s := &site{
		Console: testutil.NewConsole(t, pool), t: t, pool: pool, log: testutil.CaptureLog(t),
		now: time.Date(2026, 1, 2, 3, 4, 5, 6789, time.UTC), serve: serve,
	}
	s.restart()
	return s
}

// restart replaces the server by a new one with the same database. Requests that
// the old one is still working on go on there.
func (s *site) restart() {
	st := store.New(s.pool, testutil.NewRecorder(s.t))
	s.service = idempotency.New(st, s.clock)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.calls++
		serve := s.serve
		s.mu.Unlock()
		serve(w, r)
	})
	r := chi.NewRouter()
	r.With(idempotency.OfSession, s.service.Wrap).Handle("/sessions/{id}", handler)
	r.With(s.service.Wrap).Handle("/*", handler)
	s.handler = httpx.Recover(r)
}

func (s *site) clock() time.Time {
	s.mu.Lock()
	now, tick := s.now, s.tick
	s.mu.Unlock()
	if tick != nil {
		tick()
	}
	return now
}

func (s *site) onTick(tick func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tick = tick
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

func (s *site) stored() int {
	s.t.Helper()
	return s.Number(`SELECT count(*) FROM idempotency_key`)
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
		testutil.RequireError(t, res, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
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
	testutil.Receive(t, "the first", g.entered)
	for _, one := range all {
		select {
		case <-one:
			t.Fatal("answered before the first")
		default:
		}
	}
	close(g.open)
	for _, one := range all {
		res := testutil.Receive(t, "an answer", one)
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
			testutil.RequireError(t, res, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
		}
		assert.Equal(t, 1, s.called())
	}
	first := s.begin(t.Context(), "k", "x")
	testutil.Receive(t, "the first", g.entered)
	refused() // at once
	close(g.open)
	testutil.Receive(t, "the answer", first)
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
	fails := status(http.StatusInternalServerError, protocol.ErrorBody{Error: protocol.ErrorDetail{Code: "internal"}})
	g := newGate(fails)
	s.does(g.serve)
	first := s.begin(t.Context(), "k", "x")
	testutil.Receive(t, "the first", g.entered)
	second := s.begin(t.Context(), "k", "x")
	testutil.MustWait(t, second)
	close(g.open)
	testutil.RequireError(t, testutil.Receive(t, "the first answer", first), http.StatusInternalServerError, protocol.ErrorCodeInternal)
	testutil.RequireError(t, testutil.Receive(t, "the second answer", second), http.StatusInternalServerError, protocol.ErrorCodeInternal)
	assert.Equal(t, 1, s.called(), "it was repeated before it had failed")

	s.does(status(http.StatusOK, "good"))
	assert.Equal(t, http.StatusOK, s.post("k", "x").Code)
	s.does(fails)
	assert.Equal(t, http.StatusOK, s.post("k", "x").Code)
}

// It can have changed something before that.
func TestWrap_Panics_IsUnknownForEver(t *testing.T) {
	s := newEcho(t)
	g := newGate(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
		panic("my secret")
	})
	s.does(g.serve)
	first := s.begin(t.Context(), "k", "x")
	testutil.Receive(t, "the first", g.entered)
	second := s.begin(t.Context(), "k", "x")
	testutil.MustWait(t, second)
	close(g.open)
	answers := []*httptest.ResponseRecorder{
		testutil.Receive(t, "the first answer", first), testutil.Receive(t, "the second answer", second),
	}
	s.does(status(http.StatusCreated, "carried out twice"))
	answers = append(answers, s.post("k", "x"))
	s.restart()
	for _, answer := range append(answers, s.post("k", "x")) {
		testutil.RequireError(t, answer, http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
		assert.Equal(t, answers[0].Body.String(), answer.Body.String())
	}
	assert.Equal(t, 1, s.called())
	assert.Contains(t, s.log.String(), "a request handler panicked")
	assert.Contains(t, s.log.String(), "TestWrap_Panics_IsUnknownForEver", "the stack")
	assert.NotContains(t, s.log.String(), "my secret")
}

// Those that wait for the first one must not take it for a success. As nothing was carried
// out, the next one is.
func TestWrap_PanicsBeforeItIsCarriedOut_IsNoSuccess(t *testing.T) {
	s := newEcho(t)
	entered, open := make(chan struct{}), make(chan struct{})
	s.onTick(func() { close(entered); <-open; panic("my secret") })
	first := s.begin(t.Context(), "k", "x")
	testutil.Receive(t, "the first", entered)
	second := s.begin(t.Context(), "k", "x")
	testutil.MustWait(t, second)
	close(open)
	testutil.RequireError(t, testutil.Receive(t, "the first answer", first), http.StatusInternalServerError, protocol.ErrorCodeInternal)
	testutil.RequireError(t, testutil.Receive(t, "the second answer", second), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	assert.Zero(t, s.called())
	assert.NotContains(t, s.log.String(), "my secret")

	s.onTick(nil)
	assert.Equal(t, http.StatusCreated, s.post("k", "x").Code)
}

func TestWrap_ClientGoesAway_IsFinishedAndAnsweredLater(t *testing.T) {
	s := newEcho(t)
	g := newGate(status(http.StatusCreated, "made"))
	s.does(g.serve)
	ctx, leave := context.WithCancel(t.Context())
	first := s.begin(ctx, "k", "x")
	working := testutil.Receive(t, "the first", g.entered)
	leave()
	assert.NoError(t, working.Err(), "the work must not notice")
	_, limited := working.Deadline()
	assert.False(t, limited)

	during := s.begin(t.Context(), "k", "x")
	testutil.MustWait(t, during)
	close(g.open)
	testutil.Receive(t, "the end of the first", first)
	for _, res := range []*httptest.ResponseRecorder{testutil.Receive(t, "the repeated one", during), s.post("k", "x")} {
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
	testutil.Receive(t, "the first", g.entered)
	ctx, leave := context.WithCancel(t.Context())
	second := s.begin(ctx, "k", "x")
	testutil.MustWait(t, second)
	leave()
	testutil.Receive(t, "the second", second)
	close(g.open)
	assert.Equal(t, http.StatusCreated, testutil.Receive(t, "the first answer", first).Code)
}

// What has become of the first request nobody knows.
func TestWrap_ServerStoppedBeforeItAnswered_IsUnknown(t *testing.T) {
	s := newEcho(t)
	g := newGate(status(http.StatusCreated, "made"))
	s.does(g.serve)
	first := s.begin(t.Context(), "k", "x")
	testutil.Receive(t, "the first", g.entered)
	s.restart()
	s.does(status(http.StatusCreated, "made twice"))
	for range 2 {
		testutil.RequireError(t, s.post("k", "x"), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	}
	testutil.RequireError(t, s.post("k", "y"), http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
	assert.Equal(t, 1, s.called())
	close(g.open)
	testutil.Receive(t, "the first answer", first)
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
	testutil.RequireError(t, s.post("k", strings.Repeat("x", 1<<20+1)), http.StatusRequestEntityTooLarge, protocol.ErrorCodeInvalidRequest)
	assert.Zero(t, s.called())
	assert.Zero(t, s.stored())
}

const fault = `CREATE FUNCTION broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'broken'; END $$;
	CREATE TRIGGER broken BEFORE `

func TestWrap_KeyCannotBeStored_NothingIsCarriedOut(t *testing.T) {
	s := newEcho(t)
	s.Execute(fault + `INSERT ON idempotency_key FOR EACH ROW EXECUTE FUNCTION broken()`)
	testutil.RequireError(t, s.post("k", "x"), http.StatusInternalServerError, protocol.ErrorCodeInternal)
	assert.Zero(t, s.called())
	s.Execute(`DROP TRIGGER broken ON idempotency_key`)
	assert.Equal(t, http.StatusCreated, s.post("k", "x").Code)
}

func TestWrap_AnswerCannotBeStored_IsGivenButNotRepeated(t *testing.T) {
	s := newEcho(t)
	s.service.SetTimeout(100 * time.Millisecond)
	s.Execute(fault + `UPDATE ON idempotency_key FOR EACH ROW EXECUTE FUNCTION broken()`)
	assert.Equal(t, http.StatusCreated, s.post("k", "x").Code)
	testutil.RequireError(t, s.post("k", "x"), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, 1, s.called())
}

// As when PostgreSQL starts again while a request waits for the machine: the server finds
// out about each of its connections only when it uses that.
func TestWrap_AllConnectionsToTheDatabaseAreGone_TheAnswerIsKeptAllTheSame(t *testing.T) {
	s := newEcho(t)
	outside, err := pgx.ConnectConfig(t.Context(), s.pool.Config().ConnConfig)
	require.NoError(t, err)
	defer func() { _ = outside.Close(context.Background()) }()
	losing := func(answer http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			var open []*pgxpool.Conn
			for range min(4, s.pool.Config().MaxConns) {
				conn, err := s.pool.Acquire(r.Context())
				if assert.NoError(t, err) {
					open = append(open, conn)
				}
			}
			for _, conn := range open {
				conn.Release()
			}
			_, err := outside.Exec(r.Context(), `SELECT pg_terminate_backend(pid, 10000) FROM pg_stat_activity
				WHERE datname = current_database() AND pid <> pg_backend_pid()`)
			assert.NoError(t, err)
			answer(w, r)
		}
	}
	s.does(losing(status(http.StatusConflict, "no")))
	first := s.post("refused", "x")
	assert.Equal(t, http.StatusConflict, first.Code)
	s.pool.Reset()
	s.does(losing(status(http.StatusInternalServerError, protocol.ErrorBody{Error: protocol.ErrorDetail{Code: "internal"}})))
	assert.Equal(t, http.StatusInternalServerError, s.post("failed", "x").Code)

	s.pool.Reset() // this is not about the connections of the next requests
	s.does(status(http.StatusCreated, "yes"))
	again := s.post("refused", "x")
	assert.Equal(t, http.StatusConflict, again.Code)
	assert.Equal(t, first.Body.String(), again.Body.String())
	assert.Equal(t, http.StatusCreated, s.post("failed", "x").Code, "it can be tried again")
	assert.NotContains(t, s.log.String(), "cannot keep the answer")
}

// away has the server lose its database while it answers.
func (s *site) away(line *testutil.Line) {
	s.pool = line.Pool(s.t, s.pool, 2)
	s.restart()
	s.does(func(w http.ResponseWriter, _ *http.Request) {
		line.Cut(nil)
		httpx.WriteJSON(w, http.StatusCreated, "made")
	})
}

func TestWrap_TheDatabaseIsAwayForAWhile_TheAnswerIsKeptAllTheSame(t *testing.T) {
	s := newEcho(t)
	var line testutil.Line
	s.away(&line)
	s.service.SetTimeout(time.Minute)
	first := s.begin(t.Context(), "k", "x")
	require.Eventually(t, func() bool { return line.Refused() > 50 }, timeout, time.Millisecond, "it has given up")
	testutil.MustWait(t, first)
	line.Repair()
	answer := testutil.Receive(t, "the answer", first)
	assert.Equal(t, http.StatusCreated, answer.Code)
	assert.Equal(t, answer.Body.String(), s.post("k", "x").Body.String())
	assert.Equal(t, 1, s.called())
	assert.NotContains(t, s.log.String(), "cannot keep the answer")
}

func TestWrap_TheServerStopsWhileTheDatabaseIsAway_DoesNotWaitForIt(t *testing.T) {
	s := newEcho(t)
	var line testutil.Line
	s.away(&line)
	s.service.SetTimeout(time.Minute)
	ctx, stop := testutil.Stoppable(t)
	first := s.begin(ctx, "k", "x")
	require.Eventually(t, func() bool { return line.Refused() > 0 }, timeout, time.Millisecond, "it does not try")
	stop()
	assert.Equal(t, http.StatusCreated, testutil.Receive(t, "the answer", first).Code) // for which it waits no minute
	assert.Contains(t, s.log.String(), "cannot keep the answer")
	line.Repair()
	testutil.RequireError(t, s.post("k", "x"), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, 1, s.called())
}

// It may have taken effect, so it must not be carried out again.
func TestWrap_NobodyKnowsWhetherItWasCarriedOut_IsUnknownForEver(t *testing.T) {
	s := newEcho(t)
	s.does(func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteError(w, r, fmt.Errorf("store it: %w", store.ErrOutcomeUnknown))
	})
	first := s.post("k", "x")
	testutil.RequireError(t, first, http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	s.does(status(http.StatusCreated, "yes"))
	assert.Equal(t, first.Body.String(), s.post("k", "x").Body.String())
	s.restart()
	assert.Equal(t, first.Body.String(), s.post("k", "x").Body.String())
	assert.Equal(t, 1, s.called())
}

// A command may be on its way to the machine, whatever the request has come to.
func TestWrap_CutOffWhenTheServerStops_IsUnknownForEver(t *testing.T) {
	s := newEcho(t)
	unknown := func(t *testing.T, res *httptest.ResponseRecorder) {
		t.Helper()
		testutil.RequireError(t, res, http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
		assert.Equal(t, "application/json", res.Header().Get("Content-Type"))
	}
	for name, cut := range map[string]http.HandlerFunc{
		"fails":  func(w http.ResponseWriter, r *http.Request) { httpx.WriteError(w, r, r.Context().Err()) },
		"panics": func(http.ResponseWriter, *http.Request) { panic("cut off") },
	} {
		t.Run(name, func(t *testing.T) {
			s.does(func(w http.ResponseWriter, r *http.Request) {
				<-r.Context().Done()
				cut(w, r)
			})
			calls := s.called()
			ctx, stop := testutil.Stoppable(t)
			first := s.begin(ctx, name, "x")
			s.WaitFor(`SELECT count(*) = 1 FROM idempotency_key WHERE key = $1`, name)
			second := s.begin(ctx, name, "x")
			testutil.MustWait(t, second)
			stop()
			unknown(t, testutil.Receive(t, "the second answer", second))
			unknown(t, testutil.Receive(t, "the first answer", first))

			s.restart()
			s.does(status(http.StatusCreated, "carried out twice"))
			unknown(t, s.post(name, "x"))
			assert.Equal(t, calls+1, s.called())
		})
	}
}

func TestWrap_FinishedWhenTheServerStops_KeepsItsAnswer(t *testing.T) {
	s := newEcho(t)
	ctx, stop := testutil.Stoppable(t)
	s.does(func(w http.ResponseWriter, r *http.Request) {
		stop()
		<-r.Context().Done()
		httpx.WriteJSON(w, http.StatusCreated, "made")
	})
	first := testutil.Receive(t, "the answer", s.begin(ctx, "k", "x"))
	s.restart()
	for _, res := range []*httptest.ResponseRecorder{first, s.post("k", "x")} {
		assert.Equal(t, http.StatusCreated, res.Code)
		assert.JSONEq(t, `"made"`, res.Body.String())
	}
	assert.Equal(t, 1, s.called())
}

func TestWrap_TheServerStopsBeforeTheKeyIsStored_NothingIsCarriedOut(t *testing.T) {
	s := newEcho(t)
	release := s.Lock(`LOCK TABLE idempotency_key`)
	ctx, stop := testutil.Stoppable(t)
	first := s.begin(ctx, "k", "x")
	s.WaitForBlocked(1)
	stop()
	testutil.RequireError(t, testutil.Receive(t, "the answer", first), http.StatusInternalServerError, protocol.ErrorCodeInternal)
	release()
	assert.Zero(t, s.called())
	assert.Equal(t, http.StatusCreated, s.post("k", "x").Code)
}
