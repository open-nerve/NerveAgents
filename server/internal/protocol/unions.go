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

func (*Hello) edgeToCenter()         {}
func (*MachineStatus) edgeToCenter() {}
func (*Records) edgeToCenter()       {}
func (*SessionInfo) edgeToCenter()   {}
func (*Live) edgeToCenter()          {}
func (*CommandResult) edgeToCenter() {}
func (*CommandsState) edgeToCenter() {}

// CenterToEdge is a message from the center to the edge program.
type CenterToEdge interface{ centerToEdge() }

func (*HelloOK) centerToEdge()          {}
func (*HelloRejected) centerToEdge()    {}
func (*RecordsAck) centerToEdge()       {}
func (*SessionGone) centerToEdge()      {}
func (*Watch) centerToEdge()            {}
func (*Command) centerToEdge()          {}
func (*CommandResultAck) centerToEdge() {}
func (*CommandsPending) centerToEdge()  {}
