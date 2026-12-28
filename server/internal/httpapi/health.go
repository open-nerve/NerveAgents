// Package httpapi serves the health check.
package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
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
// listed by the name of the dependency.
func Health(version string, checks map[string]Check) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body := healthBody{Status: "ok", Version: version, Components: map[string]string{}}
		status := http.StatusOK

		var mu sync.Mutex
		var wg sync.WaitGroup
		for name, check := range checks {
			wg.Go(func() {
				err := runCheck(r.Context(), check)

				mu.Lock()
				defer mu.Unlock()
				if err == nil {
					body.Components[name] = "ok"
					return
				}
				// The reason goes to the log only: it can name internal addresses.
				slog.Warn("health check failed", "component", name, "error", err)
				body.Components[name] = "down"
				body.Status = "degraded"
				status = http.StatusServiceUnavailable
			})
		}
		wg.Wait()

		httpx.WriteJSON(w, status, body)
	}
}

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
