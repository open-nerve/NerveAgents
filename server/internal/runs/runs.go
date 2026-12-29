// Package runs lets those who ask for the same long piece of work, while it is
// going on, share one run of it.
package runs

import (
	"context"
	"errors"
	"sync"

	"github.com/open-nerve/nerveagents/server/internal/stopping"
)

// Group is the runs that are going on, by their keys. The zero value is ready to
// use.
type Group struct {
	mu      sync.Mutex // only for the map and the counts, never held for long
	current map[string]*run
}

type run struct {
	done      chan struct{} // closed when err is set
	err       error
	followers int // calls that wait for the run
}

// Do runs fn. If a run with this key is going on already, it waits for that one
// instead, and returns its error. Those who wait may give up, by their ctx, without
// stopping the run. As others may depend on it, fn gets a context that does not end
// with ctx either, only when the server stops, and needs limits of its own.
func (g *Group) Do(ctx context.Context, key string, fn func(context.Context) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	g.mu.Lock()
	if found := g.current[key]; found != nil {
		found.followers++
		g.mu.Unlock()
		select {
		case <-found.done:
			return found.err
		case <-ctx.Done():
			g.mu.Lock()
			defer g.mu.Unlock()
			found.followers--
			return ctx.Err()
		}
	}
	// The error stays if the run panics.
	begun := &run{done: make(chan struct{}), err: errors.New("the run did not end")}
	if g.current == nil {
		g.current = map[string]*run{}
	}
	g.current[key] = begun
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		delete(g.current, key)
		close(begun.done)
	}()

	err := fn(stopping.Detach(ctx))
	begun.err = err // not before fn has returned, as it could panic
	return err
}

// Running tells whether a run with this key is going on.
func (g *Group) Running(key string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.current[key] != nil
}

// Followers is the number of calls of Do that wait for the run of another.
func (g *Group) Followers(key string) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	if found := g.current[key]; found != nil {
		return found.followers
	}
	return 0
}
