package sessions

import (
	"encoding/json"
	"sync"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// The first report fixes the header. Keep its action beside it so a later
// reclassification cannot reuse it. Never retain the wire body or reference.
type toolHeader struct {
	Action  protocol.ToolAction `json:"action"`
	Hint    *protocol.ToolHint  `json:"hint,omitempty"`
	Preview *string             `json:"preview,omitempty"`
}

// Only validated enum pairs enter this bounded cache. Previews, even if
// valid, must never become cache keys or outlive the request in memory.
type toolHintKey struct {
	action protocol.ToolAction
	hint   protocol.ToolHint
}

var knownToolHints sync.Map

func validHeaderField(action protocol.ToolAction, hint *protocol.ToolHint, preview *string) bool {
	raw, err := protocol.Marshal(protocol.ToolSummary{
		Action: action, Hint: hint, Preview: preview, Status: "unknown", Runtime: "unknown", History: "unknown",
	})
	return err == nil && protocol.Validate("ToolSummary", raw) == nil
}

func (key toolHintKey) valid() bool {
	if _, ok := knownToolHints.Load(key); ok {
		return true
	}
	if !validHeaderField(key.action, &key.hint, nil) {
		return false
	}
	knownToolHints.Store(key, true)
	return true
}

// Apply the same policy on ingestion and when opening a restored history.
// Check each field independently so a refused preview cannot hide a hint.
func checkedHeader(action protocol.ToolAction, hint *protocol.ToolHint, preview *string) toolHeader {
	h := toolHeader{Action: action}
	if hint != nil && (toolHintKey{action, *hint}).valid() {
		h.Hint = hint
	}
	// Even if a damaged record also has the wrong action, a web search
	// must never expose its query as a command.
	if hint != nil && *hint == "web_search" {
		return h
	}
	if preview != nil && validHeaderField(action, nil, preview) {
		text := protocol.MaskToolPreview(*preview)
		if text == "" || (action == "external" && text != *preview) {
			return h
		}
		// A one-character value may grow when masked.
		if chars := []rune(text); len(chars) > 320 {
			text = string(chars[:319]) + "…"
		}
		h.Preview = &text
	}
	return h
}

func toolRecordBody(summary protocol.ToolSummary) (json.RawMessage, error) {
	h := checkedHeader(summary.Action, summary.Hint, summary.Preview)
	if h.Hint == nil && h.Preview == nil {
		return json.RawMessage("{}"), nil
	}
	return protocol.Marshal(h)
}

func headerString[T ~string](data json.RawMessage) *T {
	var v T
	if len(data) == 0 || json.Unmarshal(data, &v) != nil || v == "" {
		return nil
	}
	return &v
}

func readToolHeader(data json.RawMessage, summary *protocol.ToolSummary) {
	var fields map[string]json.RawMessage
	if len(data) <= 2 || json.Unmarshal(data, &fields) != nil {
		return
	}
	action := headerString[protocol.ToolAction](fields["action"])
	if action == nil || *action != summary.Action {
		return
	}
	h := checkedHeader(*action, headerString[protocol.ToolHint](fields["hint"]), headerString[string](fields["preview"]))
	summary.Hint, summary.Preview = h.Hint, h.Preview
}
