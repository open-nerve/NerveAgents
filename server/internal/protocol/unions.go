// Package protocol holds the messages that the server, the edge program and the
// web page exchange. The definitions are in protocol/schema at the root of the
// repository; generated.go and the copies in schema/ come from them (make gen).
package protocol

import "encoding/json"

// The generator cannot express "one of several", so these types stand in for
// the unions of the definitions. What differs from member to member stays raw:
// decode it into the generated type that Kind calls for.
//
// A decoded message keeps the content of these raw parts (Body, Params, the
// result of a command, a live event), not their bytes: names are sorted, and of
// a repeated name only the last one remains.

// DurableRecord is one record that the edge program reports.
type DurableRecord struct {
	Seq      int             `json:"seq"`
	TurnID   string          `json:"turnId"`
	At       string          `json:"at"`
	EventID  *string         `json:"eventId,omitempty"`
	CallKey  *string         `json:"callKey,omitempty"`  // only approval_requested has one on the envelope
	NativeID *string         `json:"nativeId,omitempty"` // only agent_message has one
	Kind     string          `json:"kind"`
	Body     json.RawMessage `json:"body"`
}

// TimelineRecord is one record as the web page shows it.
type TimelineRecord struct {
	ID        int64           `json:"id"`
	TurnID    string          `json:"turnId"`
	At        string          `json:"at"`
	Kind      string          `json:"kind"`
	MessageID *string         `json:"messageId,omitempty"` // only agent_message has one
	Body      json.RawMessage `json:"body"`
}

// TimelineChange is a visible row or a turn's coverage in view 2. A turn
// has no record position or timestamp. Kind determines the type of Body.
type TimelineChange struct {
	Kind            string          `json:"kind"`
	TurnID          string          `json:"turnId"`
	Revision        Revision        `json:"revision"`
	RecordID        PositiveLong    `json:"recordId,omitempty"`
	At              Timestamp       `json:"at,omitempty"`
	MessageID       *string         `json:"messageId,omitempty"`       // agent_message
	SegmentID       *PositiveLong   `json:"segmentId,omitempty"`       // tool_call or approval
	Call            *ToolLocation   `json:"call,omitempty"`            // linked approval
	AnswerCommandID *ToolIdentifier `json:"answerCommandId,omitempty"` // claimed approval
	Body            json.RawMessage `json:"body"`
}

// HistoryRecord represents a main timeline row.
type HistoryRecord TimelineChange

// SegmentMember represents a tool call or approval within a segment.
type SegmentMember TimelineChange

// Command is an instruction of the center to the edge program.
type Command struct {
	Type      string          `json:"type"`
	CommandID string          `json:"commandId"`
	Kind      CommandKind     `json:"kind"`
	Params    json.RawMessage `json:"params"`
}

// LiveEvent is one of the live events, which the center only passes on.
type LiveEvent = json.RawMessage

// EdgeToCenter is a message from the edge program to the center.
type EdgeToCenter interface{ edgeToCenter() }

func (*Hello) edgeToCenter()            {}
func (*ToolDetailResult) edgeToCenter() {}
func (*MachineStatus) edgeToCenter()    {}
func (*Records) edgeToCenter()          {}
func (*SessionInfo) edgeToCenter()      {}
func (*Live) edgeToCenter()             {}
func (*CommandResult) edgeToCenter()    {}
func (*CommandsState) edgeToCenter()    {}

// CenterToEdge is a message from the center to the edge program.
type CenterToEdge interface{ centerToEdge() }

func (*HelloOK) centerToEdge()          {}
func (*HelloRejected) centerToEdge()    {}
func (*ToolDetailRead) centerToEdge()   {}
func (*ToolDetailCancel) centerToEdge() {}
func (*RecordsAck) centerToEdge()       {}
func (*RecordsPaused) centerToEdge()    {}
func (*SessionGone) centerToEdge()      {}
func (*Watch) centerToEdge()            {}
func (*Command) centerToEdge()          {}
func (*CommandResultAck) centerToEdge() {}
func (*CommandsPending) centerToEdge()  {}

// Matches checks the wire identity. A read may advance to history while the
// request is in flight, but cannot go back to a running snapshot. The caller
// must also recheck the connection, access, phase and binding before delivery.
func (read *ToolDetailRead) Matches(result *ToolDetailResult) bool {
	if result == nil || (read.Phase == "history" && result.Detail != nil && result.Detail.Source != "history") {
		return false
	}
	return result.RequestID == read.RequestID && result.SessionID == read.SessionID &&
		result.TurnID == read.TurnID && result.CallKey == read.CallKey && result.BindingVersion == read.BindingVersion
}
