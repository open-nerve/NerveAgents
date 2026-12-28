package testutil

import (
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// NothingRunning waits until no goroutine is in functions whose names begin with
// prefix any more, such as "internal/name." for those of a package.
func NothingRunning(t testing.TB, prefix string) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(time.Millisecond) {
		left := running(prefix)
		if len(left) == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Errorf("still running:\n%s", strings.Join(left, "\n\n"))
			return
		}
	}
}

// WaitRunning returns once a goroutine is in all of these functions, such as
// "internal/name.(*Type).method": one that has got there and waits.
func WaitRunning(t testing.TB, functions ...string) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		for _, stack := range running(functions[0]) {
			if !slices.ContainsFunc(functions, func(name string) bool { return !strings.Contains(stack, "/"+name+"(") }) {
				return
			}
		}
	}
	t.Fatalf("no goroutine is in %s", strings.Join(functions, " and "))
}

func running(prefix string) (found []string) {
	stacks := make([]byte, 4<<20)
	stacks = stacks[:runtime.Stack(stacks, true)]
	for stack := range strings.SplitSeq(string(stacks), "\n\n") {
		if strings.Contains(stack, "/"+prefix) {
			found = append(found, stack)
		}
	}
	return found
}
