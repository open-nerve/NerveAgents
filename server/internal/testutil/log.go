package testutil

import (
	"bytes"
	"encoding/json"
	"log"
	"log/slog"
	"strings"
	"sync"
	"testing"
)

// Log keeps what is logged, also while the test reads it.
type Log struct {
	mu   sync.Mutex
	text bytes.Buffer
}

// Write adds to the log.
func (l *Log) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(p)
}

// String returns the log so far.
func (l *Log) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

// Lines returns the lines so far that have this message, without their times. The log
// has to be JSON.
func (l *Log) Lines(t testing.TB, message string) (lines []map[string]any) {
	t.Helper()
	for text := range strings.Lines(l.String()) {
		var line map[string]any
		if err := json.Unmarshal([]byte(text), &line); err != nil {
			t.Fatalf("a line of the log is not JSON: %v", err)
		}
		if line["msg"] == message {
			delete(line, "time")
			lines = append(lines, line)
		}
	}
	return lines
}

// CaptureLog returns what goes to the default logger from now on until the test
// ends, at every level.
func CaptureLog(t testing.TB) *Log {
	t.Helper()
	RestoreLog(t)
	logged := &Log{}
	slog.SetDefault(slog.New(slog.NewJSONHandler(logged, &slog.HandlerOptions{Level: slog.LevelDebug})))
	return logged
}

// RestoreLog puts the default logger back when the test ends, for tests of code
// that replaces it.
func RestoreLog(t testing.TB) {
	t.Helper()
	previous, output, flags := slog.Default(), log.Writer(), log.Flags()
	t.Cleanup(func() {
		slog.SetDefault(previous)
		// SetDefault also redirects the log package, and restoring the original
		// logger does not undo that.
		log.SetOutput(output)
		log.SetFlags(flags)
	})
}
