package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/stopping"
)

// Close ends all that the server does. At once it takes no more requests, the sweeps
// end, and so do the connections of the machines and the pages. The requests in
// progress have five seconds to come to their end by themselves. Then everything that
// goes on without its client is cut off too, see package stopping: a deletion is rolled
// back, and what a machine has made of a command is not waited for.
//
// It returns when nothing is left, which normally takes no more than a moment, or when
// ctx ends; the error then says what is still going on, and that is cut off at once.
// Calling it again waits for the same.
func (a *App) Close(ctx context.Context) error {
	slog.Info("the server ends its work", "open", a.requests.refuse())
	a.endSweeps()
	inTime := time.AfterFunc(a.limits.grace, func() {
		slog.Warn("what is still going on is cut off", "open", a.requests.count())
		a.stop()
	})
	defer inTime.Stop()

	parts := []struct {
		name string
		end  func(context.Context) error
	}{
		{"the connections of the machines", a.gateway.Close},
		{"the connections of the pages", a.pages.Close},
		{"the sweeps", func(ctx context.Context) error { return ended(ctx, a.swept) }},
		{"the requests", func(ctx context.Context) error { return ended(ctx, a.requests.idle) }},
	}
	left := make([]error, len(parts))
	var all sync.WaitGroup
	for i, part := range parts {
		all.Go(func() {
			if err := part.end(ctx); err != nil {
				left[i] = fmt.Errorf("%s have not ended: %w", part.name, err)
				return
			}
			slog.Info("a part of the server has ended", "part", part.name)
		})
	}
	all.Wait()
	a.stop() // for what is left, if time is over
	if err := errors.Join(left...); err != nil {
		return err
	}

	closed := make(chan struct{})
	go func() {
		defer close(closed)
		_ = a.live.Close() // always nil
	}()
	if err := ended(ctx, closed); err != nil {
		return fmt.Errorf("the relay for live content has not ended: %w", err)
	}
	return nil
}

// ended waits until done is closed, or returns the error of ctx when that ends first.
func ended(ctx context.Context, done <-chan struct{}) error {
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// track has every request end when the server stops, and Close wait for it.
func (a *App) track(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.requests.begin() {
			w.Header().Set("Connection", "close")
			httpx.WriteJSON(w, http.StatusServiceUnavailable, protocol.ErrorBody{
				Error: apierr.New(protocol.ErrorCodeInternal, "the server is stopping").Detail(),
			})
			return
		}
		defer a.requests.end()
		ctx, done := stopping.With(r.Context(), a.stopped)
		defer done()
		// The context ends neither the wait for the rest of a body nor that for a client
		// that does not take its answer.
		forget := context.AfterFunc(a.stopped, func() {
			network := http.NewResponseController(w)
			_ = network.SetReadDeadline(time.Now()) // only tests have no network
			_ = network.SetWriteDeadline(time.Now().Add(a.limits.answer))
		})
		defer forget()
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// requests counts what is going on.
type requests struct {
	mu       sync.Mutex
	open     int
	refusing bool
	idle     chan struct{} // closed when refusing and without open ones
}

func newRequests() *requests { return &requests{idle: make(chan struct{})} }

// begin returns false if there are to be no more requests; otherwise end has to be
// called.
func (r *requests) begin() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.refusing {
		return false
	}
	r.open++
	return true
}

func (r *requests) end() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.open--
	if r.refusing && r.open == 0 {
		close(r.idle)
	}
}

// refuse returns how many are still open.
func (r *requests) refuse() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.refusing {
		r.refusing = true
		if r.open == 0 {
			close(r.idle)
		}
	}
	return r.open
}

func (r *requests) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.open
}
