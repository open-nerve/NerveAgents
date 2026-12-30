// Package push names what the rest of the server tells the web pages, without
// knowing how it gets there.
package push

import (
	"net/url"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// View is fixed before registering a page or fetching any records.
type View uint8

// Legacy and Timeline select the two web views.
const (
	Legacy   View = 1
	Timeline View = 2
)

// RequestedView rejects ambiguous selectors. Omitting it keeps an existing
// page on the first protocol, even after the center has been upgraded.
func RequestedView(rawQuery string) (View, bool) {
	q, err := url.ParseQuery(rawQuery)
	if err != nil {
		return 0, false
	}
	v, ok := q["view"]
	if !ok {
		return Legacy, true
	}
	if len(v) != 1 || v[0] != "2" {
		return 0, false
	}
	return Timeline, true
}

// Subscription is read under the same lock that registers a page.
type Subscription struct {
	Session   protocol.Session
	MachineID string
	Epoch     protocol.ToolIdentifier
	Revision  protocol.Revision
}

// Event is one message for the web pages.
type Event struct {
	SessionID string // only for the pages that watch this session; empty: for every page
	Message   any    // one of the …Push types of package protocol
}

// VisibleTo keeps the two timeline formats apart. Ordinary session,
// machine and command notifications are shared by both protocols.
func (e Event) VisibleTo(v View) bool {
	switch m := e.Message.(type) {
	case protocol.ApprovalPush:
		return v == Legacy && e.SessionID != "" && m.SessionID == e.SessionID
	case protocol.RecordPush:
		switch m.Record.Kind {
		case "user_message", "agent_message", "notice", "approval", "turn_end":
			return v == Legacy && e.SessionID != "" && m.SessionID == e.SessionID
		}
		return false
	case protocol.TimelineChangedPush:
		return v == Timeline && e.SessionID != "" && m.SessionID == e.SessionID
	case protocol.MachinePush, protocol.MachineRemovedPush, protocol.CommandPush, protocol.TurnPush,
		protocol.SessionPush, protocol.SessionRemovedPush:
		return true
	default:
		// Non-broadcast replies and new message types require an explicit route.
		return false
	}
}

// Publisher passes events on to the pages. Publish keeps their order and
// returns at once: it only puts them in a queue.
type Publisher interface {
	Publish(events ...Event)
}

// Reader identifies the public capability to match against the current
// machine. The action shown to the user cannot identify the reader:
// read_file and run_test may both have been reported as a command.
func Reader(itemType protocol.ToolItemType) *protocol.ReaderKind {
	switch itemType {
	case protocol.ToolItemTypeCommandExecution:
		return new(protocol.ReaderKindCommand)
	case protocol.ToolItemTypeFileChange:
		return new(protocol.ReaderKindChanges)
	case protocol.ToolItemTypeMcpToolCall:
		return new(protocol.ReaderKindIntegration)
	}
	return nil
}
