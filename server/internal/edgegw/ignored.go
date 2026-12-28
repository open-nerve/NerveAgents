package edgegw

import (
	"bytes"
	"encoding/json"
	"slices"
	"sync"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// logLimit lets one line a second into the log. The zero value is ready to use.
type logLimit struct {
	mu      sync.Mutex
	next    time.Time
	skipped int
}

// allow reports whether a line may be logged now, and how many have been left out
// since the last one.
func (l *logLimit) allow() (skipped int, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.Before(l.next) {
		l.skipped++
		return 0, false
	}
	skipped = l.skipped
	l.next, l.skipped = now.Add(time.Second), 0
	return skipped, true
}

// The kinds of messages that may be named in the log. Any other text in their
// place is content.
var kinds = []string{
	string(protocol.HelloTypeHello), string(protocol.MachineStatusTypeMachineStatus),
	string(protocol.RecordsTypeRecords), string(protocol.SessionInfoTypeSessionInfo),
	string(protocol.LiveTypeLive), string(protocol.CommandResultTypeCommandResult),
	string(protocol.CommandsStateTypeCommandsState),
}

// kindOf finds out what a message is that was not decoded. It may be cut off or
// invalid after its type.
func kindOf(data []byte) string {
	const unknown = "unknown"
	decoder := json.NewDecoder(bytes.NewReader(data))
	if start, err := decoder.Token(); err != nil || start != json.Delim('{') {
		return unknown
	}
	for decoder.More() {
		name, err := decoder.Token()
		if err != nil {
			return unknown
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return unknown
		}
		if name != "type" {
			continue
		}
		var kind string
		if err := json.Unmarshal(value, &kind); err != nil || !slices.Contains(kinds, kind) {
			return unknown
		}
		return kind
	}
	return unknown
}
