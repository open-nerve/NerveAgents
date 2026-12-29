package httpapi_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/httpapi"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func get(h http.Handler, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

// Anybody can ask, as often as they like.
func TestHealthz_ManyFailures_AreOneLineASecondForEachComponent(t *testing.T) {
	log := testutil.CaptureLog(t)
	synctest.Test(t, func(*testing.T) {
		h := httpapi.Health("0.1.0-test", checks{"database": down}, checks{"redis": down})
		for range 300 {
			get(h, "/healthz")
		}
		time.Sleep(time.Second)
		get(h, "/healthz")
	})
	for _, component := range []string{"database", "redis"} {
		lines := slices.DeleteFunc(log.Lines(t, "health check failed"), func(line map[string]any) bool { return line["component"] != component })
		assert.Equal(t, []map[string]any{
			{"level": "WARN", "msg": "health check failed", "component": component, "error": "dial tcp 10.0.0.5:6379: connection refused", "not_logged": 0.0},
			{"level": "WARN", "msg": "health check failed", "component": component, "error": "dial tcp 10.0.0.5:6379: connection refused", "not_logged": 299.0},
		}, lines)
	}
}

type checks = map[string]httpapi.Check

func ok(context.Context) error { return nil }

func down(context.Context) error {
	return errors.New("dial tcp 10.0.0.5:6379: connection refused")
}

func TestHealthz_AllUp(t *testing.T) {
	h := httpapi.Health("0.1.0-test", checks{"database": ok}, checks{"redis": ok})
	rec := get(h, "/healthz")
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `{"status":"ok","version":"0.1.0-test","components":{"database":"ok","redis":"ok"}}`, rec.Body.String())
}

// Whoever probes takes a server that answers with 503 for broken, and may restart it or
// send nobody there.
func TestHealthz_OneDown_IsNamedWithoutDetails_AndOnlyARequiredOneIsAFailure(t *testing.T) {
	for name, tc := range map[string]struct {
		database, redis httpapi.Check
		status          int
		components      string
	}{
		"redis":    {ok, down, http.StatusOK, `{"database":"ok","redis":"down"}`},
		"database": {down, ok, http.StatusServiceUnavailable, `{"database":"down","redis":"ok"}`},
		"both":     {down, down, http.StatusServiceUnavailable, `{"database":"down","redis":"down"}`},
	} {
		t.Run(name, func(t *testing.T) {
			rec := get(httpapi.Health("0.1.0-test", checks{"database": tc.database}, checks{"redis": tc.redis}), "/healthz")
			assert.Equal(t, tc.status, rec.Code)
			assert.JSONEq(t, `{"status":"degraded","version":"0.1.0-test","components":`+tc.components+`}`, rec.Body.String())
			assert.NotContains(t, rec.Body.String(), "10.0.0.5")
		})
	}
}

func TestHealthz_HangingCheck_TimesOutWithin2Seconds(t *testing.T) { // 重点检查 3
	hang := func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }
	h := httpapi.Health("0.1.0-test", checks{"database": hang}, nil)
	start := time.Now()
	rec := get(h, "/healthz")
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.Less(t, time.Since(start), 3*time.Second)
}

// A dependency client may not honour the deadline; the response must not wait for it.
func TestHealthz_CheckIgnoringDeadline_StillAnswers(t *testing.T) { // 重点检查 3
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	stuck := func(context.Context) error { <-release; return nil }
	h := httpapi.Health("0.1.0-test", checks{"database": stuck}, nil)

	answered := make(chan *httptest.ResponseRecorder, 1)
	go func() { answered <- get(h, "/healthz") }()

	select {
	case rec := <-answered:
		assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
		assert.JSONEq(t, `{"status":"degraded","version":"0.1.0-test","components":{"database":"down"}}`, rec.Body.String())
	case <-time.After(3 * time.Second):
		t.Fatal("health check did not answer within 3 seconds")
	}
}

func TestHealthz_HeadMatchesGetWithoutABody(t *testing.T) {
	for name, tc := range map[string]struct {
		database, redis httpapi.Check
		status          int
	}{
		"healthy":     {ok, ok, 200},
		"degraded":    {ok, down, 200},
		"unavailable": {down, ok, 503},
	} {
		t.Run(name, func(t *testing.T) {
			h := httpapi.Health("1.2.3", checks{"database": tc.database}, checks{"redis": tc.redis})
			body := get(h, "/healthz")
			head := httptest.NewRecorder()
			h.ServeHTTP(head, httptest.NewRequest(http.MethodHead, "/healthz", nil))
			assert.Equal(t, tc.status, head.Code)
			assert.Equal(t, body.Header(), head.Header())
			assert.Empty(t, head.Body.Bytes())
		})
	}
}

func TestHealthz_ProbeDisconnectIsNotADependencyFailure(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		t.Run(method, func(t *testing.T) {
			log := testutil.CaptureLog(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			check := func(ctx context.Context) error {
				cancel()
				<-ctx.Done()
				return ctx.Err()
			}
			h := httpapi.Health("1.2.3", checks{"database": check}, checks{"redis": check})
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequestWithContext(ctx, method, "/healthz", nil))
			assert.ErrorIs(t, ctx.Err(), context.Canceled)
			assert.Empty(t, log.Lines(t, "health check failed"))
			assert.Empty(t, w.Body.Bytes())
			assert.NotEqual(t, http.StatusServiceUnavailable, w.Code)
		})
	}
}
