package logsafe_test

import (
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestLimit_OneLineASecond_AndTheNextSaysHowManyWereLeftOut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var limit logsafe.Limit
		allow := func(wantSkipped int, wantOK bool) {
			t.Helper()
			skipped, ok := limit.Allow()
			assert.Equal(t, wantOK, ok)
			assert.Equal(t, wantSkipped, skipped)
		}
		allow(0, true)
		for range 300 {
			allow(0, false)
		}
		time.Sleep(time.Second - time.Millisecond)
		allow(0, false)
		time.Sleep(time.Millisecond)
		allow(301, true)
		allow(0, false)
		time.Sleep(time.Minute)
		allow(1, true)
	})
}

// While Redis is away, the client logs something for every health check, which anybody
// can ask for.
func TestRedisLogger_IsLimited(t *testing.T) {
	log := testutil.CaptureLog(t)
	synctest.Test(t, func(t *testing.T) {
		var logger logsafe.RedisLogger
		for range 300 {
			logger.Printf(t.Context(), "failed: %v", errors.New("dial"))
		}
		time.Sleep(time.Second)
		logger.Printf(t.Context(), "failed: %v", errors.New("dial"))
	})
	lines := log.Lines(t, "redis client")
	assert.Len(t, lines, 2)
	assert.EqualValues(t, 299, lines[1]["not_logged"])
}
