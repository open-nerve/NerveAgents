//go:build integration

package live

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestRelay_PassesOnToEveryRelay_InOrder(t *testing.T) {
	log := testutil.CaptureLog(t)
	l := newLine(t, testutil.StartRedis(t))
	first, second := l.relay(defaults()), l.relay(defaults())
	first.works()
	second.works()

	var expected []*protocol.LivePush
	for i := range 100 {
		m := delta("s1", fmt.Sprint("a secret <text> ", i))
		first.Publish(m)
		expected = append(expected, m)
	}
	assert.Equal(t, expected, first.receive(len(expected)))
	assert.Equal(t, expected, second.receive(len(expected)))
	assert.Empty(t, log.String())
}

func TestRelay_RedisStops_NobodyWaits_AndItWorksAgainLater(t *testing.T) {
	log := testutil.CaptureLog(t)
	server := testutil.NewRedis(t)
	l := newLine(t, server.URL())
	r := l.relay(eager())
	r.works()
	var expected []string
	for range 2 {
		server.Stop()
		expected = append(expected, stopped)
		waitForLog(t, log, expected...)

		done := make(chan struct{})
		go func() {
			defer close(done)
			for range 100_000 {
				r.Publish(delta("s1", "a secret text"))
			}
		}()
		testutil.Receive(t, "the end of publishing", done)
		failures := l.dialed()
		require.Eventually(t, func() bool { return l.dialed() > failures+20 }, timeout, time.Millisecond)

		server.Start()
		l.lead(server.URL())
		r.works()
		expected = append(expected, back)
		waitForLog(t, log, expected...)
	}
	assert.NotContains(t, log.String(), "secret")
}

// As when the machine of Redis is gone, or the network: no connection breaks.
func TestRelay_RedisFallsSilent_IsNoticed(t *testing.T) {
	log := testutil.CaptureLog(t)
	l := newLine(t, testutil.StartRedis(t))
	limits := eager()
	limits.quiet = time.Second
	r := l.relay(limits)
	r.works()
	l.hold(true)
	waitForLog(t, log, stopped) // nobody publishes, so the relay has to ask
	l.hold(false)
	r.works()
	waitForLog(t, log, stopped, back)

	// Being quiet is no fault.
	dials, asked := l.dialed(), l.written()
	require.Eventually(t, func() bool { return l.written() >= asked+3 }, timeout, time.Millisecond)
	assert.Equal(t, dials, l.dialed())
	assert.Equal(t, []string{stopped, back}, logged(t, log))
}

// While Redis does not answer, only so much waits, and nobody waits for that.
func TestRelay_RedisIsSlow_TheRestIsDropped(t *testing.T) {
	testutil.CaptureLog(t)
	limits := defaults()
	limits.sendTime = time.Hour
	for name, tc := range map[string]struct {
		message *protocol.LivePush
		waiting int
	}{
		"many":  {delta("s1", "text"), 256},
		"large": {delta("s1", strings.Repeat("x", 1<<20)), 15}, // of a little more than 1 MiB each
	} {
		t.Run(name, func(t *testing.T) {
			l := newLine(t, testutil.StartRedis(t))
			l.patience = time.Hour
			r := l.relay(limits)
			t.Cleanup(func() {
				l.hold(false) // or a connection that the library makes at this moment would wait for an hour
				l.cut()
			})
			r.works()
			l.hold(true)
			r.Publish(tc.message) // on its way, without an answer
			require.Eventually(t, func() bool { return len(r.queue) == 0 }, timeout, time.Millisecond)
			done := make(chan struct{})
			go func() {
				defer close(done)
				for range 2 * tc.waiting {
					r.Publish(tc.message)
				}
			}()
			testutil.Receive(t, "the end of publishing", done)
			assert.Len(t, r.queue, tc.waiting)
			assert.LessOrEqual(t, r.waiting.Load(), int64(16<<20))
		})
	}
}

// Another program can write to the same channel.
func TestRelay_WhatIsNotLiveContent_IsNotDelivered(t *testing.T) {
	log := testutil.CaptureLog(t)
	l := newLine(t, testutil.StartRedis(t))
	r := l.relay(defaults())
	r.works()
	client := l.client()
	valid, err := protocol.Marshal(delta("s1", "valid"))
	require.NoError(t, err)
	for _, payload := range []string{
		"", "secret", `{"type":"live"}`, `{"type":"keepalive"}`,
		`{"type":"live","sessionId":"s1","turnId":"t1","event":{"kind":"secret"}}`,
		`{"type":"live","sessionId":"s1","turnId":"t1","secret":1,"event":{"kind":"usage","used":1,"size":2}}`,
		string(valid),
	} {
		require.NoError(t, client.Publish(t.Context(), channel, payload).Err())
	}
	assert.Equal(t, delta("s1", "valid"), r.receive(1)[0])
	assert.Equal(t, []string{"something in redis is not live content"}, logged(t, log), "one line for all of them")
	assert.NotContains(t, log.String(), "secret")
}

// If the line falls silent for too long in the middle of a message, the library has
// already taken the first part, and reads the second one as an answer of Redis. What
// it makes of that depends on the first character, and nearly all of its errors quote
// the text.
func TestRelay_AMessageIsCutInHalf_NothingOfItIsLogged(t *testing.T) {
	log := testutil.CaptureLog(t)
	l := newLine(t, testutil.StartRedis(t))
	r := l.relay(eager())
	for _, first := range `x>-+:$*%~=#,(_!|` {
		r.works()
		second := string(first) + "secret-2 and more"
		l.splitBefore(second)
		r.Publish(delta("s1", "secret-1 "+second))
		require.Eventually(t, l.hasSplit, timeout, time.Millisecond)
	}
	r.works()
	assert.Contains(t, log.String(), stopped)
	for line := range strings.Lines(log.String()) {
		assert.NotContains(t, line, "secret")
	}
}

func TestRelay_RedisRefusesToSend_IsLoggedOnce(t *testing.T) {
	log := testutil.CaptureLog(t)
	l := newLine(t, testutil.StartRedis(t))
	r := l.relay(defaults())
	r.works()
	admin := l.client()
	require.NoError(t, admin.Do(context.Background(), "ACL", "SETUSER", "default", "-publish").Err())
	const attempts = 10
	for range attempts {
		r.Publish(delta("s1", "a secret text"))
	}
	// An empty queue still allows the last PUBLISH to be in flight. Restore
	// permission only after this Redis has refused every attempt.
	require.EventuallyWithT(t, func(c *assert.CollectT) {
		entries, err := admin.ACLLog(t.Context(), attempts).Result()
		require.NoError(c, err)
		var refused int64
		for _, entry := range entries {
			if entry.Reason == "command" && entry.Object == "publish" {
				refused += entry.Count
			}
		}
		assert.EqualValues(c, attempts, refused)
	}, timeout, time.Millisecond)
	waitForLog(t, log, stopped)
	assert.Contains(t, log.String(), "NOPERM")

	require.NoError(t, admin.Do(context.Background(), "ACL", "SETUSER", "default", "+publish").Err())
	r.works()
	waitForLog(t, log, stopped, back)
	assert.NotContains(t, log.String(), "secret")
}

func TestRelay_CloseWhileEverybodyPublishes(t *testing.T) {
	testutil.CaptureLog(t)
	l := newLine(t, testutil.StartRedis(t))
	for range 20 {
		r := l.relay(defaults())
		r.works()
		var publishing sync.WaitGroup
		stop := make(chan struct{})
		for range 4 {
			publishing.Go(func() {
				for {
					select {
					case <-stop:
						return
					default:
						r.Publish(delta(probe, "text"))
					}
				}
			})
		}
		require.NoError(t, r.Close())
		close(stop)
		publishing.Wait()
	}
}
