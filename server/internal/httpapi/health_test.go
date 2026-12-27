package httpapi_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/httpapi"
	"github.com/stretchr/testify/assert"
)

func get(h http.Handler, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

func TestHealthz_AllUp(t *testing.T) {
	ok := func(context.Context) error { return nil }
	h := httpapi.NewRouter(httpapi.Deps{Version: "0.1.0-test", Checks: map[string]httpapi.Check{"database": ok, "redis": ok}})
	rec := get(h, "/healthz")
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `{"status":"ok","version":"0.1.0-test","components":{"database":"ok","redis":"ok"}}`, rec.Body.String())
}

func TestHealthz_OneDown_Returns503AndNamesItWithoutDetails(t *testing.T) {
	ok := func(context.Context) error { return nil }
	down := func(context.Context) error { return errors.New("dial tcp 10.0.0.5:6379: connection refused") }
	h := httpapi.NewRouter(httpapi.Deps{Version: "0.1.0-test", Checks: map[string]httpapi.Check{"database": ok, "redis": down}})
	rec := get(h, "/healthz")
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.JSONEq(t, `{"status":"degraded","version":"0.1.0-test","components":{"database":"ok","redis":"down"}}`, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), "10.0.0.5")
}

func TestHealthz_HangingCheck_TimesOutWithin2Seconds(t *testing.T) { // 重点检查 3
	hang := func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }
	h := httpapi.NewRouter(httpapi.Deps{Version: "0.1.0-test", Checks: map[string]httpapi.Check{"database": hang}})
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
	h := httpapi.NewRouter(httpapi.Deps{Version: "0.1.0-test", Checks: map[string]httpapi.Check{"database": stuck}})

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

func TestUnknownPath_Returns404JSON(t *testing.T) {
	h := httpapi.NewRouter(httpapi.Deps{Version: "0.1.0-test"})
	rec := get(h, "/nope")
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.JSONEq(t, `{"error":{"code":"invalid_request","message":"not found"}}`, rec.Body.String())
}
