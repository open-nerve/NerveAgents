// Package stopping has the work of the server end when the server stops.
//
// Some of that work must not end when a client goes away: once a change has begun, it
// is carried out and followed up, whoever has asked for it. But nothing may keep the
// server from stopping, neither a deletion that takes minutes nor the wait for a
// machine. So the signal that the server stops travels as a value in the context of
// everything that it does. Detach leaves the client behind, and keeps the signal.
package stopping

import "context"

type signalKey struct{}

// With returns a context for something that the server does. It ends with ctx, or with
// signal, which ends when the server stops and nothing is waited for any longer. The
// caller has to call the function that comes with it when that is done.
func With(ctx, signal context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.WithValue(ctx, signalKey{}, signal))
	forget := context.AfterFunc(signal, cancel)
	return ctx, func() { forget(); cancel() }
}

// Detach is context.WithoutCancel, except that the context still ends when the server
// stops. What must not be cut off even then, such as a commit, needs
// context.WithoutCancel and a limit of its own.
//
// Outside With there is no signal, so the context never ends.
func Detach(ctx context.Context) context.Context {
	values := context.WithoutCancel(ctx)
	if signal := signalOf(ctx); signal != nil {
		return detached{signal, values}
	}
	return values
}

// Now reports whether the server stops, so that whatever has failed under ctx may only
// have been cut off by that.
func Now(ctx context.Context) bool {
	signal := signalOf(ctx)
	return signal != nil && signal.Err() != nil
}

func signalOf(ctx context.Context) context.Context {
	signal, _ := ctx.Value(signalKey{}).(context.Context)
	return signal
}

// detached ends with one context and has the values of another.
type detached struct {
	context.Context // the signal
	values          context.Context
}

func (d detached) Value(key any) any { return d.values.Value(key) }

// AfterFunc is what package context looks for in contexts that are not its own.
// Without it, each context made from this one would have a goroutine that waits.
func (d detached) AfterFunc(fn func()) (stop func() bool) { return context.AfterFunc(d.Context, fn) }
