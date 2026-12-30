package protocol_test

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func TestToolPreviewPolicy(t *testing.T) {
	data, err := os.ReadFile("../../../protocol/tool-preview-cases.json")
	require.NoError(t, err)
	var cases struct{ Allow, Block []string }
	require.NoError(t, json.Unmarshal(data, &cases))
	require.NotEmpty(t, cases.Allow)
	require.NotEmpty(t, cases.Block)
	for _, line := range cases.Allow {
		require.True(t, protocol.SafeToolPreview(line), line)
	}
	for _, line := range cases.Block {
		require.False(t, protocol.SafeToolPreview(line), line)
	}
	require.False(t, protocol.SafeToolPreview(string([]byte{0xff})))
	require.False(t, protocol.SafeToolPreview(strings.Repeat("a", 128)))
}
