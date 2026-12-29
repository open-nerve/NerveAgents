package testutil

import (
	"context"
	"testing"

	"github.com/open-nerve/nerveagents/server/internal/stopping"
)

// Stoppable returns a context as everything that a server does has one, and stop, by
// which the server says that it waits no longer.
func Stoppable(t testing.TB) (ctx context.Context, stop context.CancelFunc) {
	signal, stop := context.WithCancel(context.Background())
	ctx, cancel := stopping.With(t.Context(), signal)
	t.Cleanup(cancel)
	t.Cleanup(stop)
	return ctx, stop
}
