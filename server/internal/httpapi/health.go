// Package httpapi serves the health check.
package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
)

// checkTimeout is how long one dependency check may take.
const checkTimeout = 2 * time.Second

// Check reports whether one dependency works; nil means it does.
type Check func(context.Context) error

type healthBody struct {
	Status  string `json:"status"`
	Version string `json:"version"`
	// encoding/json writes map keys in sorted order.
	Components map[string]string `json:"components"`
}

// Health reports whether the server and what it depends on work. The checks are
// listed by the name of the dependency. Without a required one the status is 503. The
// server does its work without the optional ones, so nobody should take it for broken:
// then the status is 200, and only the body says what is missing.
func Health(version string, required, optional map[string]Check) http.HandlerFunc {
	limits := map[string]*logsafe.Limit{} // anybody can ask, as often as they like
	for _, checks := range []map[string]Check{required, optional} {
		for name := range checks {
			limits[name] = new(logsafe.Limit)
		}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Context().Err() != nil {
			return
		}
		body := healthBody{Status: "ok", Version: version, Components: map[string]string{}}
		status := http.StatusOK

		var mu sync.Mutex
		var wg sync.WaitGroup
		run := func(checks map[string]Check, statusWithout int) {
			for name, check := range checks {
				wg.Go(func() {
					err := runCheck(r.Context(), check)

					if r.Context().Err() != nil {
						return
					}
					mu.Lock()
					defer mu.Unlock()
					if err == nil {
						body.Components[name] = "ok"
						return
					}
					// The reason goes to the log only: it can name internal addresses.
					if skipped, ok := limits[name].Allow(); ok {
						slog.Warn("health check failed", "component", name, "error", logsafe.Error(err), "not_logged", skipped)
					}
					body.Components[name] = "down"
					body.Status = "degraded"
					status = max(status, statusWithout)
				})
			}
		}
		run(required, http.StatusServiceUnavailable)
		run(optional, http.StatusOK)
		wg.Wait()

		if r.Context().Err() != nil {
			return
		}
		if r.Method == http.MethodHead {
			w = headersOnly{w}
		}
		httpx.WriteJSON(w, status, body)
	}
}

// HEAD uses the same status and headers as GET, including when a check fails.
type headersOnly struct{ http.ResponseWriter }

func (headersOnly) Write(p []byte) (int, error) { return len(p), nil }

// runCheck returns after checkTimeout at the latest, even if check ignores its
// context. Such a check keeps running in the background until it returns.
func runCheck(ctx context.Context, check Check) error {
	ctx, cancel := context.WithTimeout(ctx, checkTimeout)
	defer cancel()

	done := make(chan error, 1)
	go func() { done <- check(ctx) }()

	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}
