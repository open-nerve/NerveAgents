package stopping_test

import (
	"context"
	"runtime"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/stopping"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

type key struct{}

func TestWith_EndsWithTheClientAndWithTheServer(t *testing.T) {
	for name, tc := range map[string]struct{ client, server, stops bool }{
		"the client goes away": {client: true},
		"the server stops":     {server: true, stops: true},
	} {
		t.Run(name, func(t *testing.T) {
			client, leave := context.WithCancel(t.Context())
			signal, stop := context.WithCancel(t.Context())
			defer stop()
			defer leave()
			ctx, cancel := stopping.With(client, signal)
			defer cancel()
			assert.NoError(t, ctx.Err())
			assert.False(t, stopping.Now(ctx))
			if tc.client {
				leave()
			}
			if tc.server {
				stop()
			}
			testutil.Receive(t, "the end", ctx.Done())
			assert.Equal(t, tc.stops, stopping.Now(ctx))
		})
	}
}

func TestWith_Cancelled_EndsNothingElse(t *testing.T) {
	signal, stop := context.WithCancel(t.Context())
	defer stop()
	ctx, cancel := stopping.With(t.Context(), signal)
	other, cancelOther := stopping.With(t.Context(), signal)
	defer cancelOther()
	cancel()
	assert.ErrorIs(t, ctx.Err(), context.Canceled)
	assert.NoError(t, signal.Err())
	assert.NoError(t, other.Err())
	assert.False(t, stopping.Now(ctx))
}

func TestDetach_LeavesTheClientAndItsLimitBehind_NotTheServer(t *testing.T) {
	client, leave := context.WithTimeout(context.WithValue(t.Context(), key{}, "value"), time.Hour)
	signal, stop := context.WithCancel(t.Context())
	defer stop()
	ctx, cancel := stopping.With(client, signal)
	defer cancel()

	before := runtime.NumGoroutine()
	work := stopping.Detach(ctx)
	limited, end := context.WithTimeout(work, time.Hour)
	defer end()
	again := stopping.Detach(limited) // as by a function that is called for the work
	assert.LessOrEqual(t, runtime.NumGoroutine(), before, "each would wait for the signal until the work is done")

	leave()
	cancel()
	for _, ctx := range []context.Context{work, limited, again} {
		assert.NoError(t, ctx.Err())
		assert.Equal(t, "value", ctx.Value(key{}))
	}
	_, hasLimit := again.Deadline()
	assert.False(t, hasLimit)

	stop()
	for _, ctx := range []context.Context{work, limited, again} {
		testutil.Receive(t, "the end", ctx.Done())
		assert.ErrorIs(t, ctx.Err(), context.Canceled)
		assert.True(t, stopping.Now(ctx))
	}
}

// As in the tests of single packages.
func TestDetach_WithoutASignal_NeverEnds(t *testing.T) {
	client, leave := context.WithCancel(context.WithValue(t.Context(), key{}, "value"))
	ctx := stopping.Detach(client)
	leave()
	assert.NoError(t, ctx.Err())
	assert.Nil(t, ctx.Done())
	assert.Equal(t, "value", ctx.Value(key{}))
	assert.False(t, stopping.Now(client))
}
