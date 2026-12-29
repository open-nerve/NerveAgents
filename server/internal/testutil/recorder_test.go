package testutil

import (
	"runtime"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

func removed(sessionID string) push.Event {
	return push.Event{Message: protocol.SessionRemovedPush{
		Type: protocol.SessionRemovedPushTypeSessionRemoved, SessionID: sessionID,
	}}
}

func isRemoved(sessionID string) func(push.Event) bool {
	return func(e push.Event) bool { return e == removed(sessionID) }
}

// failures stands in for a test that is expected to fail.
type failures struct {
	testing.TB
	failed bool
}

func (f *failures) Helper()               {}
func (f *failures) Errorf(string, ...any) { f.failed = true }
func (f *failures) Fatalf(string, ...any) { f.failed = true; runtime.Goexit() }

func TestRecorder_KeepsEventsInOrder_AndWaitFindsEarlierAndLaterOnes(t *testing.T) {
	r := NewRecorder(t)
	r.Publish(removed("s1"), removed("s2"))
	assert.Equal(t, removed("s2"), r.Wait(t, isRemoved("s2")))

	go r.Publish(removed("s3"))
	r.Wait(t, isRemoved("s3"))
	assert.Equal(t, []push.Event{removed("s1"), removed("s2"), removed("s3")}, r.Events())
}

func TestRecorder_MessageThatIsNotInTheProtocol_FailsTheTest(t *testing.T) {
	for name, message := range map[string]any{
		"nothing":           nil,
		"an empty id":       removed("").Message,
		"another direction": protocol.Watch{Type: protocol.WatchTypeWatch, SessionID: "s1"},
		"not JSON":          make(chan int),
	} {
		f := &failures{}
		NewRecorder(f).Publish(push.Event{Message: message})
		assert.True(t, f.failed, name)
	}
}

func TestRecorder_WaitForAnEventThatNeverComes_EndsTheTest(t *testing.T) {
	f, r := &failures{}, NewRecorder(t)
	r.timeout = time.Millisecond
	r.Publish(removed("s1"))

	ended := make(chan struct{})
	go func() {
		defer close(ended)
		r.Wait(f, isRemoved("s2"))
	}()
	<-ended
	require.True(t, f.failed)
}
