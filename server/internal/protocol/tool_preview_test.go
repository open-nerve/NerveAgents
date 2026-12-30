package protocol_test

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func TestToolPreviewPolicy(t *testing.T) {
	data, err := os.ReadFile("../../../protocol/tool-preview-cases.json")
	require.NoError(t, err)
	var cases struct {
		Allow, Block []string
		Mask         [][2]string
	}
	require.NoError(t, json.Unmarshal(data, &cases))
	require.NotEmpty(t, cases.Allow)
	require.NotEmpty(t, cases.Block)
	for _, line := range cases.Allow {
		require.Equal(t, line, protocol.MaskToolPreview(line))
	}
	for _, line := range cases.Block {
		require.Empty(t, protocol.MaskToolPreview(line))
	}
	require.Empty(t, protocol.MaskToolPreview(string([]byte{0xff})))
	require.NotEmpty(t, cases.Mask)
	for _, pair := range cases.Mask {
		require.Equal(t, pair[1], protocol.MaskToolPreview(pair[0]))
		require.Equal(t, pair[1], protocol.MaskToolPreview(pair[1]))
	}

}
