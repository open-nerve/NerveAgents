package runs_test

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/runs"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// begin starts a run that goes on until end is called with what it returns.
func begin(ctx context.Context, t *testing.T, g *runs.Group, key string) (result <-chan error, end func(error)) {
	t.Helper()
	begun, proceed, done := make(chan struct{}), make(chan error, 1), make(chan error, 1)
	go func() {
		done <- g.Do(ctx, key, func(ctx context.Context) error {
			close(begun)
			err := <-proceed
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		})
	}()
	testutil.Receive(t, "the run", begun)
	return done, func(err error) { proceed <- err }
}

// follow asks for the same while it is going on.
func follow(ctx context.Context, t *testing.T, g *runs.Group, key string) <-chan error {
	t.Helper()
	before, done := g.Followers(key), make(chan error, 1)
	go func() {
		done <- g.Do(ctx, key, func(context.Context) error {
			t.Error("a second run beside the first")
			return nil
		})
	}()
	require.Eventually(t, func() bool { return g.Followers(key) == before+1 }, 20*time.Second, time.Millisecond)
	return done
}

func TestDo_SharesTheRunAndItsResult(t *testing.T) {
	var g runs.Group
	ctx, cancel := context.WithCancel(t.Context())
	first, end := begin(ctx, t, &g, "a")
	cancel() // the others still want it
	second := follow(t.Context(), t, &g, "a")
	leaving, leave := context.WithCancel(t.Context())
	third := follow(leaving, t, &g, "a")
	leave()
	assert.ErrorIs(t, testutil.Receive(t, "the one who gave up", third), context.Canceled)
	assert.Equal(t, 1, g.Followers("a"))

	assert.NoError(t, g.Do(t.Context(), "b", func(context.Context) error { return nil }), "another key does not wait")
	testutil.MustWait(t, second)
	end(assert.AnError)
	assert.Equal(t, assert.AnError, testutil.Receive(t, "the run", first))
	assert.Equal(t, assert.AnError, testutil.Receive(t, "the follower", second))

	assert.NoError(t, g.Do(t.Context(), "a", func(context.Context) error { return nil }), "the next one starts anew")
	assert.ErrorIs(t, g.Do(ctx, "a", func(context.Context) error { t.Error("nobody waits for it"); return nil }), context.Canceled)
}

func TestDo_Panics_TheOthersGetAnError(t *testing.T) {
	var g runs.Group
	proceed, begun, first := make(chan struct{}), make(chan struct{}), make(chan any, 1)
	go func() {
		defer func() { first <- recover() }()
		_ = g.Do(context.Background(), "a", func(context.Context) error {
			close(begun)
			<-proceed
			panic("broken")
		})
	}()
	testutil.Receive(t, "the run", begun)
	second := follow(t.Context(), t, &g, "a")
	close(proceed)
	assert.Equal(t, "broken", testutil.Receive(t, "the panic", first))
	assert.Error(t, testutil.Receive(t, "the follower", second))
}

func TestDo_TheServerStops_EndsTheRunAndTheWaiting(t *testing.T) {
	var g runs.Group
	ctx, stop := testutil.Stoppable(t)
	begun, first := make(chan struct{}), make(chan error, 1)
	go func() {
		first <- g.Do(ctx, "a", func(ctx context.Context) error {
			close(begun)
			<-ctx.Done()
			return assert.AnError
		})
	}()
	testutil.Receive(t, "the run", begun)
	second := follow(ctx, t, &g, "a")
	testutil.MustWait(t, first)
	stop()
	assert.Equal(t, assert.AnError, testutil.Receive(t, "the run", first))
	assert.Error(t, testutil.Receive(t, "the one who waited", second))
}
