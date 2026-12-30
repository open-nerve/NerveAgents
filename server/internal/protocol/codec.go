package protocol

import (
	"encoding/json"
	"maps"
	"slices"
	"time"
)

// Version is the version of the protocol, the content of
// protocol/PROTOCOL_VERSION. The two ends only work together on the same one.
const Version = 4

const maxFrameBytes = 4 << 20

// The Go type of each "type" of message.
var (
	edgeMessages = map[string]func() EdgeToCenter{
		"hello":              func() EdgeToCenter { return new(Hello) },
		"tool_detail_result": func() EdgeToCenter { return new(ToolDetailResult) },
		"machine_status":     func() EdgeToCenter { return new(MachineStatus) },
		"records":            func() EdgeToCenter { return new(Records) },
		"session_info":       func() EdgeToCenter { return new(SessionInfo) },
		"live":               func() EdgeToCenter { return new(Live) },
		"command_result":     func() EdgeToCenter { return new(CommandResult) },
		"commands_state":     func() EdgeToCenter { return new(CommandsState) },
	}
	centerMessages = map[string]func() CenterToEdge{
		"tool_detail_read":   func() CenterToEdge { return new(ToolDetailRead) },
		"tool_detail_cancel": func() CenterToEdge { return new(ToolDetailCancel) },
		"hello_ok":           func() CenterToEdge { return new(HelloOK) },
		"hello_rejected":     func() CenterToEdge { return new(HelloRejected) },
		"records_ack":        func() CenterToEdge { return new(RecordsAck) },
		"records_paused":     func() CenterToEdge { return new(RecordsPaused) },
		"session_gone":       func() CenterToEdge { return new(SessionGone) },
		"watch":              func() CenterToEdge { return new(Watch) },
		"command":            func() CenterToEdge { return new(Command) },
		"command_result_ack": func() CenterToEdge { return new(CommandResultAck) },
		"commands_pending":   func() CenterToEdge { return new(CommandsPending) },
	}
)

// DecodeEdgeToCenter reads and checks a message of the edge program. Every
// error is an *Error.
func DecodeEdgeToCenter(data []byte) (EdgeToCenter, error) {
	return decode(data, "EdgeToCenter", edgeMessages)
}

// DecodeCenterToEdge reads and checks a message of the center; the simulated
// edge program of tests uses it. Every error is an *Error.
func DecodeCenterToEdge(data []byte) (CenterToEdge, error) {
	return decode(data, "CenterToEdge", centerMessages)
}

// EncodeCenterToEdge writes a message, and refuses one that the other end would
// not accept.
func EncodeCenterToEdge(m CenterToEdge) ([]byte, error) {
	return encode(m, DecodeCenterToEdge)
}

// EncodeEdgeToCenter is the counterpart of EncodeCenterToEdge for the edge
// program.
func EncodeEdgeToCenter(m EdgeToCenter) ([]byte, error) {
	return encode(m, DecodeEdgeToCenter)
}

// messageName finds the definition named by the raw type and command kind.
// A known message type may still have an unknown command kind.
func (s definitionSet) messageName(union string, value any) (name string, known bool) {
	object, _ := value.(map[string]any)
	messageType, _ := object["type"].(string)
	messageKind, _ := object["kind"].(string)

	for _, member := range s.leaves(union) {
		if def := s[member]; def.messageType == messageType {
			known = true
			if def.kind == "" || def.kind == messageKind {
				name = member
			}
		}
	}
	return name, known
}

// decode finds the one definition that "type" and, for commands, "kind" name,
// checks the message against it and fills the Go type.
func decode[T any](data []byte, union string, messages map[string]func() T) (T, error) {
	var none T
	if len(data) > maxFrameBytes {
		return none, invalidMessage("", "bytes")
	}
	value, err := parse(data)
	if err != nil {
		return none, err
	}
	object, _ := value.(map[string]any)
	messageType, _ := object["type"].(string)
	set := definitions()
	name, known := set.messageName(union, value)
	create, registered := messages[messageType]
	switch {
	case !known || !registered:
		return none, &Error{Reason: reasonUnknownType}
	case name == "":
		return none, invalidMessage("/kind", "enum")
	}
	if err := set.check(name, value, data); err != nil {
		return none, err
	}

	message := create()
	if err := set.fill(message, name, value); err != nil {
		return none, err
	}
	return message, nil
}

// fill sets target, a pointer, to a value that was checked against the
// definition of that name, which must not be a union.
func (s definitionSet) fill(target any, name string, value any) error {
	// The Go type is filled from the value that was checked, not from the bytes
	// of the message: encoding/json ignores the case of names and merges
	// repeated ones. The handshake accepts unknown names, which therefore are
	// left out.
	if object, ok := value.(map[string]any); ok {
		declared := maps.Clone(object)
		maps.DeleteFunc(declared, func(key string, _ any) bool {
			return !slices.Contains(s[name].properties, key)
		})
		value = declared
	}
	checked, err := Marshal(value)
	if err != nil {
		return &Error{Reason: reasonInvalidJSON}
	}
	if err := json.Unmarshal(checked, target); err != nil {
		// A number such as 1.0 or 1e30 is an integer for the schema but does
		// not fit a Go int. The error of encoding/json quotes it.
		return invalidMessage("", "type")
	}
	return nil
}

func encode[T any](m T, decode func([]byte) (T, error)) ([]byte, error) {
	data, err := Marshal(m)
	if err != nil {
		// Only raw JSON that is not JSON can get here.
		return nil, &Error{Reason: reasonInvalidJSON}
	}
	if _, err := decode(data); err != nil {
		return nil, err
	}
	return data, nil
}

// FormatTime writes a time the way the definition of Timestamp asks for: in UTC,
// with milliseconds.
func FormatTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}
