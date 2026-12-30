// Package testutil holds what the tests of several packages share: the real
// services that integration tests run against, and stand-ins for parts of the
// server.
package testutil

import (
	"encoding/json"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

// Recorder is a push.Publisher that keeps every event. An event that the web
// page would not understand fails the test.
type Recorder struct {
	t       testing.TB
	timeout time.Duration // of Wait

	mu      sync.Mutex
	events  []push.Event
	changed chan struct{} // closed when there are new events
}

// NewRecorder returns a Recorder for the test t.
func NewRecorder(t testing.TB) *Recorder {
	return &Recorder{t: t, timeout: 10 * time.Second, changed: make(chan struct{})}
}

// Publish checks and records the events.
func (r *Recorder) Publish(events ...push.Event) {
	for _, event := range events {
		data, err := json.Marshal(event.Message)
		if err == nil {
			switch event.Message.(type) {
			case protocol.TimelineChangedPush:
				err = protocol.Validate("CenterToWebV2", data)
			default:
				err = protocol.Validate("CenterToWeb", data)
			}
		}
		if err != nil {
			r.t.Errorf("published a message that is not in the protocol: %T: %v", event.Message, err)
		}
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, events...)
	close(r.changed)
	r.changed = make(chan struct{})
}

// Events returns what has been published so far, in that order.
func (r *Recorder) Events() []push.Event {
	events, _ := r.snapshot()
	return events
}

// Wait returns the first event that matches, among those published before the
// call too. The test ends if there is none in time.
func (r *Recorder) Wait(t testing.TB, matches func(push.Event) bool) push.Event {
	t.Helper()
	deadline := time.After(r.timeout)
	for {
		events, changed := r.snapshot()
		if i := slices.IndexFunc(events, matches); i >= 0 {
			return events[i]
		}
		select {
		case <-changed:
		case <-deadline:
			t.Fatalf("none of the %d events published within %v matches", len(events), r.timeout)
		}
	}
}

func (r *Recorder) snapshot() ([]push.Event, <-chan struct{}) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.events), r.changed
}
