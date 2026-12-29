//go:build integration

package app

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const password = "initial-secret"

func newApp(t *testing.T, publicURL string) *App {
	t.Helper()
	// Nothing answers there, and only the health check says so.
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1})
	return appUsingRedis(t, publicURL, client)
}

func appUsingRedis(t *testing.T, publicURL string, client *redis.Client) *App {
	t.Helper()
	t.Cleanup(func() { _ = client.Close() })
	a, err := New(t.Context(), Deps{
		Config:  config.Config{PublicURL: publicURL, InitialPassword: password},
		Pool:    testutil.NewDB(t),
		Redis:   client,
		Version: "1.2.3",
		Now:     time.Now,
	})
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, a.Close(context.Background())) })
	return a
}

func send(h http.Handler, method, path, body string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	for _, header := range headers {
		name, value, _ := strings.Cut(header, ": ")
		r.Header.Set(name, value)
	}
	res := httptest.NewRecorder()
	h.ServeHTTP(res, r)
	return res
}

func requireError(t *testing.T, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	assert.Equal(t, "application/json", res.Header().Get("Content-Type"))
	body, err := protocol.Decode[protocol.ErrorBody]("ErrorBody", res.Body.Bytes())
	require.NoError(t, err)
	assert.Equal(t, code, body.Error.Code)
}

func TestApp_EverythingIsBelowThePathOfThePublicURL(t *testing.T) {
	testutil.CaptureLog(t)
	h := newApp(t, "https://example.com/nerve").Handler()

	login := send(h, "POST", "/nerve/api/login", `{"password":"`+password+`"}`, "Origin: https://example.com")
	require.Equal(t, http.StatusOK, login.Code, login.Body.String())
	require.NoError(t, protocol.Validate("Me", login.Body.Bytes()))
	cookie, _, _ := strings.Cut(login.Header().Get("Set-Cookie"), ";")
	assert.Equal(t, http.StatusOK, send(h, "GET", "/nerve/api/me", "", "Cookie: "+cookie).Code)

	for _, path := range []string{"/", "/api", "/api/me", "/nerve", "/nerve/", "/nerve/me", "/nerve/api", "/nerve/api/", "/nerve/api/other", "/nerve/nerve/api/me", "/nervex/api/me", "/NERVE/api/me"} {
		requireError(t, send(h, "GET", path, "", "Cookie: "+cookie), 404, protocol.ErrorCodeInvalidRequest)
	}
	requireError(t, send(h, "GET", "/nerve/api/login", ""), 405, protocol.ErrorCodeInvalidRequest)

	for _, path := range []string{"/healthz", "/nerve/healthz"} {
		res := send(h, "GET", path, "")
		assert.Equal(t, http.StatusOK, res.Code, "it does its work without redis")
		assert.JSONEq(t, `{"status":"degraded","version":"1.2.3","components":{"database":"ok","redis":"down"}}`, res.Body.String())
	}
}

func TestApp_WithoutAPath(t *testing.T) {
	testutil.CaptureLog(t)
	h := newApp(t, "https://na.example").Handler()
	requireError(t, send(h, "GET", "/api/me", ""), 401, protocol.ErrorCodeUnauthorized)
	requireError(t, send(h, "GET", "/nerve/api/me", ""), 404, protocol.ErrorCodeInvalidRequest)
	assert.Equal(t, http.StatusOK, send(h, "GET", "/healthz", "").Code)

	body := `{"password":"` + password + `"}`
	requireError(t, send(h, "POST", "/api/login", body), 403, protocol.ErrorCodeOriginMismatch)
	requireError(t, send(h, "POST", "/api/login", body, "Origin: https://evil.example"), 403, protocol.ErrorCodeOriginMismatch)
	requireError(t, send(h, "POST", "/api/logout", "", "Origin: https://evil.example"), 403, protocol.ErrorCodeOriginMismatch)
	assert.Equal(t, http.StatusOK, send(h, "POST", "/api/login", body, "Origin: https://na.example").Code)
}

// Whatever later parts of the server add for the web page needs a login and, to
// change something, the right origin. What they add for edge programs does not.
func TestRouter_GuardsTheRoutesOfTheWebPageOnly(t *testing.T) {
	logged := testutil.CaptureLog(t)
	a := newApp(t, "https://na.example")
	ok := func(w http.ResponseWriter, r *http.Request) { httpx.WriteJSON(w, 200, auth.WebSessionID(r.Context())) }
	h := newRouter(routing{
		around: a.track, reads: time.Minute, health: http.NotFound, account: a.auth, pages: http.NotFoundHandler(),
		webRoutes: func(r chi.Router) {
			r.Get("/things", ok)
			r.Post("/things", ok)
			r.Get("/broken", func(http.ResponseWriter, *http.Request) { panic("my secret") })
		},
		edgeRoutes: func(r chi.Router) { r.Post("/edge/things", ok) },
	})

	const origin = "https://na.example"
	assert.Equal(t, http.StatusOK, send(h, "POST", "/api/edge/things", "").Code)
	assert.Equal(t, http.StatusOK, send(h, "POST", "/api/edge/things", "", "Origin: null").Code)

	requireError(t, send(h, "GET", "/api/things", ""), 401, protocol.ErrorCodeUnauthorized)
	requireError(t, send(h, "POST", "/api/things", "", "Origin: "+origin), 401, protocol.ErrorCodeUnauthorized)

	login := send(h, "POST", "/api/login", `{"password":"`+password+`"}`, "Origin: "+origin)
	require.Equal(t, http.StatusOK, login.Code)
	cookie, _, _ := strings.Cut(login.Header().Get("Set-Cookie"), ";")
	assert.Equal(t, http.StatusOK, send(h, "GET", "/api/things", "", "Cookie: "+cookie).Code)
	assert.Equal(t, http.StatusOK, send(h, "POST", "/api/things", "", "Cookie: "+cookie, "Origin: "+origin).Code)
	requireError(t, send(h, "POST", "/api/things", "", "Cookie: "+cookie), 403, protocol.ErrorCodeOriginMismatch)
	requireError(t, send(h, "DELETE", "/api/things", "", "Cookie: "+cookie), 405, protocol.ErrorCodeInvalidRequest)

	requireError(t, send(h, "GET", "/api/broken", "", "Cookie: "+cookie), 500, protocol.ErrorCodeInternal)
	assert.Contains(t, logged.String(), "app_integration_test.go")
	assert.NotContains(t, logged.String(), "my secret")
}

// A route that somebody adds in the wrong place would be open to everybody.
func TestApp_EveryRouteOfTheWebPageNeedsALogin(t *testing.T) {
	testutil.CaptureLog(t)
	h := newApp(t, "https://na.example").Handler()
	var checked []string
	err := chi.Walk(h.(chi.Routes), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if !strings.HasPrefix(route, "/api/") || strings.HasPrefix(route, "/api/edge/") {
			return nil
		}
		path := regexp.MustCompile(`\{[^}]*\}|\*`).ReplaceAllString(route, "x")
		res := send(h, method, path, "", "Origin: https://na.example")
		if method+" "+route == "POST /api/login" {
			assert.Equal(t, http.StatusBadRequest, res.Code)
		} else {
			assert.Equal(t, http.StatusUnauthorized, res.Code, "%s %s", method, route)
		}
		checked = append(checked, method+" "+route)
		return nil
	})
	require.NoError(t, err)
	assert.Subset(t, checked, []string{
		"POST /api/login", "POST /api/logout", "GET /api/me", "POST /api/password",
		"GET /api/enroll-codes", "POST /api/enroll-codes", "DELETE /api/enroll-codes/{id}",
		"GET /api/machines", "GET /api/machines/{id}", "PATCH /api/machines/{id}", "DELETE /api/machines/{id}",
		"GET /api/machines/{id}/projects", "POST /api/machines/{id}/projects",
		"GET /api/projects/{id}", "PATCH /api/projects/{id}", "DELETE /api/projects/{id}", "GET /api/projects/{id}/options",
		"GET /api/projects/{id}/sessions", "POST /api/projects/{id}/sessions",
		"GET /api/sessions/{id}", "PATCH /api/sessions/{id}", "DELETE /api/sessions/{id}", "GET /api/sessions/{id}/records",
		"POST /api/sessions/{id}/prompt", "POST /api/sessions/{id}/cancel", "POST /api/sessions/{id}/options",
		"POST /api/sessions/{id}/approvals/{approvalId}/answer", "GET /api/ws",
	})
}

func TestApp_MachineJoinsWithACodeFromThePage(t *testing.T) {
	testutil.CaptureLog(t)
	h := newApp(t, "https://example.com/nerve").Handler()
	const origin = "Origin: https://example.com"
	login := send(h, "POST", "/nerve/api/login", `{"password":"`+password+`"}`, origin)
	require.Equal(t, http.StatusOK, login.Code)
	name, _, _ := strings.Cut(login.Header().Get("Set-Cookie"), ";")
	cookie := "Cookie: " + name

	res := send(h, "POST", "/nerve/api/enroll-codes", "", cookie, origin)
	require.Equal(t, http.StatusCreated, res.Code, res.Body.String())
	created, err := protocol.Decode[protocol.CreatedEnrollCode]("CreatedEnrollCode", res.Body.Bytes())
	require.NoError(t, err)
	assert.Contains(t, created.InstallCommand, "--server='https://example.com/nerve' ")

	// The edge program sends neither a cookie nor an origin.
	res = send(h, "POST", "/nerve/api/edge/enroll",
		`{"code":"`+created.Code+`","hostname":"build-box","platform":"linux","arch":"x64"}`)
	require.Equal(t, http.StatusCreated, res.Code, res.Body.String())
	require.NoError(t, protocol.Validate("EnrollResponse", res.Body.Bytes()))

	res = send(h, "GET", "/nerve/api/machines", "", cookie)
	require.Equal(t, http.StatusOK, res.Code)
	list, err := protocol.Decode[protocol.MachineList]("MachineList", res.Body.Bytes())
	require.NoError(t, err)
	require.Len(t, list.Items, 1)
	assert.Equal(t, "build-box", list.Items[0].Name)
	assert.Equal(t, protocol.MachineStateOffline, list.Items[0].Status)

	// A project needs a machine that is online, which none is yet.
	projects := "/nerve/api/machines/" + list.Items[0].ID + "/projects"
	res = send(h, "GET", projects, "", cookie)
	require.Equal(t, http.StatusOK, res.Code)
	assert.JSONEq(t, `{"items":[]}`, res.Body.String())
	requireError(t, send(h, "POST", projects, `{"path":"/a"}`, cookie, origin), 400, protocol.ErrorCodeInvalidRequest)
	requireError(t, send(h, "POST", projects, `{"path":"/a"}`, cookie, origin, "Idempotency-Key: k"), 409, protocol.ErrorCodeMachineOffline)
	requireError(t, send(h, "GET", "/nerve/api/sessions/x/records", "", cookie), 404, protocol.ErrorCodeSessionNotFound)
}

func TestNew_WeakInitialPassword_IsReportedAsSuch(t *testing.T) {
	_, err := New(t.Context(), Deps{
		Config: config.Config{PublicURL: "https://na.example", InitialPassword: "too-short"},
		Pool:   testutil.NewDB(t), Version: "1.2.3", Now: time.Now,
	})
	var weak *apierr.Error
	require.ErrorAs(t, err, &weak)
	assert.Equal(t, protocol.ErrorCodePasswordTooWeak, weak.Code)
}

type pingRefusal string

func (e pingRefusal) Error() string                             { return string(e) }
func (pingRefusal) RedisError()                                 {}
func (pingRefusal) DialHook(next redis.DialHook) redis.DialHook { return next }
func (pingRefusal) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
func (e pingRefusal) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if cmd.Name() == "ping" {
			return e
		}
		return next(ctx, cmd)
	}
}

func TestApp_HealthRedisDoesNotQuoteTheReply(t *testing.T) {
	log := testutil.CaptureLog(t)
	marker := rand.Text()
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1})
	client.AddHook(pingRefusal("ERR " + marker))
	h := appUsingRedis(t, "https://na.example", client).Handler()
	res := send(h, "GET", "/healthz", "")
	require.Equal(t, http.StatusOK, res.Code)
	require.Contains(t, res.Body.String(), `"redis":"down"`)
	lines := log.Lines(t, "health check failed")
	require.Len(t, lines, 1)
	require.False(t, strings.Contains(fmt.Sprint(lines)+res.Body.String(), marker))
	require.Equal(t, "refused by redis: ERR", lines[0]["error"])
}
