package sessions

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func TestToolPreview_AllowedFields(t *testing.T) {
	limit := "ls " + strings.Repeat("文", 316) + "📎"
	for _, tc := range []struct {
		action protocol.ToolAction
		text   string
		keep   bool
	}{
		{"run_command", limit, true},
		{"run_test", "go test ./... -count=1", true},
		{"git_status", "git status -sb", true},
		{"search", "rg -n 'useState' web/src", true},
		{"external", "codex_apps: github.fetch_file", true},
		{"external", `{"tool":"lookup","arguments":"not-a-name"}`, false},
		{"run_command", limit + "…", false},
		{"read_file", "ls -a", false},
		{"change_file", "ls -a", false},
		{"other", "pwd", false},
		{"run_command", "ls\nmore", false},
		{"run_command", "ls\u200b", false},
		{"run_command", "docker login --password-stdin", true},
	} {
		body, err := toolRecordBody(protocol.ToolSummary{Action: tc.action, Preview: &tc.text})
		require.NoError(t, err)
		if !tc.keep {
			assert.JSONEq(t, "{}", string(body))
			continue
		}
		summary := toolOverview(dbgen.HistoryToolsRow{Action: string(tc.action), Body: body}, nil).Summary
		assert.Equal(t, &tc.text, summary.Preview)
	}
}

func TestToolPreview_WebSearchNeverRetainsQuery(t *testing.T) {
	hint, query := protocol.ToolHint("web_search"), "fixture query"
	body, err := toolRecordBody(protocol.ToolSummary{Action: "search", Hint: &hint, Preview: &query})
	require.NoError(t, err)
	assert.JSONEq(t, `{"action":"search","hint":"web_search"}`, string(body))

	bad := json.RawMessage(`{"action":"search","hint":"web_search","preview":"fixture query"}`)
	summary := toolOverview(dbgen.HistoryToolsRow{Action: "search", Body: bad}, nil).Summary
	assert.Equal(t, &hint, summary.Hint)
	assert.Nil(t, summary.Preview)
}

func TestToolPreview_RecheckStoredFields(t *testing.T) {
	masked := "git log --password=*** --oneline"
	line, hint := "ls -a", protocol.ToolHint("git_log")
	for _, tc := range []struct {
		body    string
		hint    *protocol.ToolHint
		preview *string
	}{
		{`{"action":"run_command","preview":"ls -a","private":"ignore"}`, nil, &line},
		{`{"action":"search","preview":"rg -n README"}`, nil, nil},
		{`{"action":"run_command","hint":"rg_search","preview":"ls -a"}`, nil, &line},
		{`{"action":"run_command","hint":"web_search","preview":"fixture query"}`, nil, nil},
		{`{"action":"run_command","hint":{},"preview":"ls -a"}`, nil, &line},
		{`{"action":"run_command","hint":"git_log","preview":{}}`, &hint, nil},
		{`{"action":"run_command","hint":"git_log","preview":"git log\nmore"}`, &hint, nil},
		{`{"action":"run_command","hint":"git_log","preview":"git log --password=fixture_MARK --oneline"}`, &hint, &masked},
	} {
		overview := toolOverview(dbgen.HistoryToolsRow{Action: "run_command", Body: json.RawMessage(tc.body)}, nil)
		assert.Equal(t, protocol.ToolSummary{Action: "run_command", Hint: tc.hint, Preview: tc.preview}, overview.Summary)
	}
}
