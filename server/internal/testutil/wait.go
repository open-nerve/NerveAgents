package testutil

import (
	"testing"
	"time"
)

// Receive returns what arrives on the channel, or a zero value once it is closed.
// The test ends if neither happens in time; what says what it has waited for.
func Receive[T any](t testing.TB, what string, from <-chan T) T {
	t.Helper()
	return receive(t, what, from, 20*time.Second)
}

func receive[T any](t testing.TB, what string, from <-chan T, limit time.Duration) T {
	t.Helper()
	select {
	case value := <-from:
		return value
	case <-time.After(limit):
		t.Fatalf("%s: not in time", what)
		panic("unreachable")
	}
}

// MustWait ends the test if done is ready soon. Code that waits as it should never
// makes this fail; code that does not is very likely to be done by then.
func MustWait[T any](t testing.TB, done <-chan T) {
	t.Helper()
	select {
	case <-done:
		t.Fatalf("did not wait")
	case <-time.After(200 * time.Millisecond):
	}
}
