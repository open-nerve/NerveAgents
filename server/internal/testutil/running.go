package testutil

import (
	"runtime"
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
