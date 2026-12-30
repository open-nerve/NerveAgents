//go:build integration

package app

import (
	"encoding/json"
	"log/slog"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// roundsLog is what all servers of TestRandom log together. There is only one logger in
// the process, so it finds out by the label of the goroutine whose line it is, see
// life.start. The function of a timer has none.
type roundsLog struct {
	mu      sync.Mutex
	secrets map[string]bool   // that must not be in it, besides the marks in all texts
	lines   []logLine         // warnings and errors, and whatever contains a secret
	anew    map[string]func() // see settled
}

type logLine struct {
	life   string // the name, or nothing
	time   time.Time
	text   string // the message, and the error or the reason if there is one
	level  slog.Level
	secret bool

	session string // that it is about, or nothing
	command string // the same
	seq     int    // the number of the record that it is about, or 0
}

func captureRounds(t *testing.T) *roundsLog {
	testutil.RestoreLog(t)
	l := &roundsLog{secrets: map[string]bool{testutil.Password: true}, anew: map[string]func(){}}
	slog.SetDefault(slog.New(slog.NewJSONHandler(l, &slog.HandlerOptions{Level: slog.LevelDebug})))
	return l
}

var labelled = regexp.MustCompile(`^goroutine \d+ [^\n]*\{life: "?([\d.]+)"?\}`)

func TestRandomLogDetectsToolLeaksWithoutEchoingThem(t *testing.T) {
	l := captureRounds(t)
	for _, field := range []string{"title", "input", "output", "error", "approval"} {
		marker := "synthetic-" + field + "-marker"
		l.keepSecret(t, marker)
		slog.Info("checking redaction", field, marker)
		lines := l.take("")
		if !assert.Len(t, lines, 1) {
			continue
		}
		assert.True(t, lines[0].secret)
		assert.Equal(t, "[redacted]", lines[0].text)
	}
}

// Write is called for each line, by the goroutine that logs it.
func (l *roundsLog) Write(line []byte) (int, error) {
	var fields struct {
		Time    time.Time
		Level   slog.Level
		Msg     string
		Error   string
		Reason  string
		Session string
		Command string
		Seq     int
	}
	if err := json.Unmarshal(line, &fields); err != nil {
		return 0, err
	}
	found := logLine{time: fields.Time, level: fields.Level, text: fields.Msg, session: fields.Session, command: fields.Command, seq: fields.Seq}
	for _, more := range []string{fields.Error, fields.Reason} {
		if more != "" {
			found.text += ": " + more
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	found.secret = strings.Contains(string(line), secret)
	for s := range l.secrets {
		found.secret = found.secret || strings.Contains(string(line), s)
	}
	if found.secret {
		found.text = "[redacted]" // fail the round without copying the leak into diagnostics
	}
	if found.level < slog.LevelWarn && !found.secret {
		return len(line), nil
	}
	stack := make([]byte, 500)
	if label := labelled.FindSubmatch(stack[:runtime.Stack(stack, false)]); label != nil {
		found.life = string(label[1])
	}
	l.lines = append(l.lines, found)
	if round, _, _ := strings.Cut(found.life, "."); found.text == settledAnew && l.anew[round] != nil {
		l.anew[round]()
	}
	return len(line), nil
}

// settled has fn called each time that a server of the round says that it settles
// everything anew. fn must not log anything.
func (l *roundsLog) settled(t *testing.T, round string, fn func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.anew[round] = fn
	t.Cleanup(func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		delete(l.anew, round)
	})
}

// keepSecret has the log look for these texts too, until the round is over.
func (l *roundsLog) keepSecret(t *testing.T, texts ...string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, s := range texts {
		l.secrets[s] = true
	}
	t.Cleanup(func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		for _, s := range texts {
			delete(l.secrets, s)
		}
	})
}

// take returns the lines of a life, or those that belong to nobody, and forgets them.
func (l *roundsLog) take(name string) (lines []logLine) {
	l.mu.Lock()
	defer l.mu.Unlock()
	var others []logLine
	for _, line := range l.lines {
		if line.life == name {
			lines = append(lines, line)
		} else {
			others = append(others, line)
		}
	}
	l.lines = others
	return lines
}

// checkLog complains about everything in the log of the server that the round does not
// explain. skipped has the records that the server must have skipped.
func (s *restless) checkLog(log *roundsLog, skipped map[written]bool) {
	for _, l := range s.all {
		for _, line := range log.take(l.name()) {
			if line.secret {
				s.t.Errorf("server %d has logged a secret: %s", l.number, line.text)
			} else if !l.explains(line, skipped) {
				s.t.Errorf("server %d has logged at %s: %s", l.number, line.time.Format("05.000"), line.text)
			}
		}
	}
}

// written is a record that the edge program has written.
type written struct {
	session string
	seq     int
}

const (
	cutInTwo    = "a message of a machine is ignored: invalid_json"
	settledAnew = "all connections are ended, as nobody knows what is stored"

	mayBeChanged = "an option may be changed, although the machine reports a failure"
)

// The machine has gone before it was accepted.
var goneEarly = regexp.MustCompile(`^a machine cannot connect: .*(EOF|closed by the machine with status -?\d+|connection reset by peer|broken pipe)$`)

// The driver of the database says one of these when it finds a connection closed.
var brokenConnection = regexp.MustCompile(`: (use of closed network connection|conn closed)$`)

// explains reports whether a warning or an error is nothing but a consequence of what the
// test does to the server and to the machine. There are eight reasons, and there must not
// be more:
func (l *life) explains(line logLine, skipped map[written]bool) bool {
	ending := l.over != nil && !line.time.Before(l.overSince)
	switch {
	case ending && l.over.crash:
		// The program was dead when it logged this, which only a test can see.
		return true
	case ending && (strings.HasSuffix(line.text, "context canceled") || strings.HasSuffix(line.text, "the server is stopping")):
		// The grace was over, so that this was cut off, or a machine has come too late. The
		// next start puts it in order.
		return true
	case brokenConnection.MatchString(line.text) && slices.ContainsFunc(l.broken, line.time.After):
		// A connection to the database has broken.
		return true
	case (line.text == settledAnew || strings.HasPrefix(line.text, "nobody knows whether a commit was carried out: ")) &&
		(l.wasWithoutDatabase() || ending):
		// It was without its database for too long, or was stopping, when it asks only once.
		return true
	case line.text == cutInTwo && l.server.round.wire.Split() > 0:
		// The connection was cut in the middle of a message, just between two reads of the
		// web socket library, which takes that for the end of the message. The machine sends
		// it again, as it is not confirmed.
		return true
	case line.text == mayBeChanged && l.server.round.gaveUp[line.command]:
		// The edge program has not waited for the agent.
		return true
	case goneEarly.MatchString(line.text):
		// The connection was cut in the middle of the greeting.
		return true
	default:
		// The machine has repeated a record under a new number, as it was killed before it
		// had noted the first one. The contract wants that, and this line for it.
		return strings.HasPrefix(line.text, "a record is skipped: ") && skipped[written{line.session, line.seq}]
	}
}

// What the function of a timer logs, which cannot be told apart by the rounds.
const cutOffInAnyRound = "what is still going on is cut off"

func (l *roundsLog) checkRest(t *testing.T) {
	for _, line := range l.take("") {
		if line.text != cutOffInAnyRound {
			t.Errorf("somebody has logged at %s: %s", line.time.Format("05.000"), line.text)
		}
	}
	assert.Empty(t, l.lines, "of lives that nobody knows")
}
