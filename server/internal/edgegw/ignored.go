package edgegw

import (
	"bytes"
	"encoding/json"
	"slices"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// The kinds of messages that may be named in the log. Any other text in their
// place is content.
var kinds = []string{
	string(protocol.HelloTypeHello), string(protocol.MachineStatusTypeMachineStatus),
	string(protocol.RecordsTypeRecords), string(protocol.SessionInfoTypeSessionInfo),
	string(protocol.LiveTypeLive), string(protocol.CommandResultTypeCommandResult),
	string(protocol.CommandsStateTypeCommandsState), string(protocol.ToolDetailResultTypeToolDetailResult),
}

// When the outer type is missing, repeated or truncated we cannot rule out
// a records message. Never let later records on that connection overtake it.
func kindOf(data []byte) string {
	const unknown = "unknown"
	if !json.Valid(data) {
		return unknown
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if start, err := d.Token(); err != nil || start != json.Delim('{') {
		return unknown
	}
	var kind string
	var value json.RawMessage
	for d.More() {
		name, err := d.Token()
		if err != nil || d.Decode(&value) != nil {
			return unknown
		}
		if name == "type" {
			if kind != "" || json.Unmarshal(value, &kind) != nil || !slices.Contains(kinds, kind) {
				return unknown
			}
		}
	}
	if kind == "" {
		return unknown
	}
	return kind
}

// Keep only a complete, validated routing key. Neither the invalid detail
// nor the peer's diagnostics may reach the page or the log.
func failedDetail(data []byte) protocol.EdgeToCenter {
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil {
		return nil
	}
	response := map[string]any{"type": "tool_detail_result", "ok": false, "reason": protocol.ToolReadFailureUnavailable}
	for _, name := range []string{"requestId", "sessionId", "turnId", "callKey", "bindingVersion"} {
		response[name] = fields[name]
	}
	raw, err := protocol.Marshal(response)
	if err != nil {
		return nil
	}
	m, err := protocol.DecodeEdgeToCenter(raw)
	if err != nil {
		return nil
	}
	return m
}
