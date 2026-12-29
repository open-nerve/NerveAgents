package testutil

import (
	"log"
	"log/slog"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestCaptureLog_UntilTheTestEnds(t *testing.T) {
	logger, output, flags := slog.Default(), log.Writer(), log.Flags()
	t.Run("captured", func(t *testing.T) {
		logged := CaptureLog(t)
		slog.Debug("first")
		log.Print("second")
		assert.Contains(t, logged.String(), "first")
		assert.Contains(t, logged.String(), "second")
	})
	assert.Same(t, logger, slog.Default())
	assert.Equal(t, output, log.Writer())
	assert.Equal(t, flags, log.Flags())
}
