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
