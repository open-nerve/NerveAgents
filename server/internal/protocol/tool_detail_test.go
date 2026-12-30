package protocol_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestDetail_BindingAndPhase(t *testing.T) {
	var request protocol.ToolDetailRead
	require.NoError(t, json.Unmarshal(readFile(t, "examples/ToolDetailRead/minimal.json"), &request))
	_, err := protocol.EncodeCenterToEdge(&request)
	require.NoError(t, err)
	request.BindingVersion++
	_, err = protocol.EncodeCenterToEdge(&request)
	assert.Error(t, err)
	request.BindingVersion--
	request.Ref = protocol.ToolRef{}
	require.NoError(t, json.Unmarshal(readFile(t, "examples/ToolRef/minimal.json"), &request.Ref))
	_, err = protocol.EncodeCenterToEdge(&request)
	assert.Error(t, err)
	request.Phase = "runtime"
	_, err = protocol.EncodeCenterToEdge(&request)
	require.NoError(t, err)
	for _, state := range []protocol.ToolRefState{"unavailable", "conflict"} {
		request.Ref.State = state
		_, err = protocol.EncodeCenterToEdge(&request)
		assert.Error(t, err)
	}
}

func TestDetail_ResultSizeAndUnmodifiedText(t *testing.T) {
	var result protocol.ToolDetailResult
	require.NoError(t, json.Unmarshal(readFile(t, "examples/ToolDetailResult/history.json"), &result))
	text := "中\n\\⚙\""
	result.Detail.Blocks[0].Text = &text
	b, err := protocol.EncodeEdgeToCenter(&result)
	require.NoError(t, err)
	text += strings.Repeat("x", (256<<10)-len(b))
	b, err = protocol.EncodeEdgeToCenter(&result)
	require.NoError(t, err)
	assert.Len(t, b, 256<<10)
	assert.EqualError(t, decodeEdge(string(b)+" "), "invalid_message at /: bytes")
	text += "\""
	_, err = protocol.EncodeEdgeToCenter(&result)
	assert.EqualError(t, err, "invalid_message at /: bytes")
	text = "a\000b"
	_, err = protocol.EncodeEdgeToCenter(&result)
	assert.Error(t, err)
	text = "a\\u0000b"
	_, err = protocol.EncodeEdgeToCenter(&result)
	assert.NoError(t, err)
}

func TestDetail_ResultBelongsToRead(t *testing.T) {
	var request protocol.ToolDetailRead
	var result protocol.ToolDetailResult
	require.NoError(t, json.Unmarshal(readFile(t, "examples/ToolDetailRead/minimal.json"), &request))
	require.NoError(t, json.Unmarshal(readFile(t, "examples/ToolDetailResult/history.json"), &result))
	assert.True(t, request.Matches(&result))
	for _, change := range []func(*protocol.ToolDetailResult){
		func(r *protocol.ToolDetailResult) { r.RequestID = "r2" },
		func(r *protocol.ToolDetailResult) { r.SessionID = "s2" },
		func(r *protocol.ToolDetailResult) { r.TurnID = "t2" },
		func(r *protocol.ToolDetailResult) { r.CallKey = "k2" },
		func(r *protocol.ToolDetailResult) { r.BindingVersion++ },
	} {
		other := result
		change(&other)
		assert.False(t, request.Matches(&other))
	}
}

func TestDetail_OnlyTheEdgeMayAdvanceTheReadToHistory(t *testing.T) {
	var read protocol.ToolDetailRead
	require.NoError(t, json.Unmarshal(readFile(t, "examples/ToolDetailRead/minimal.json"), &read))
	for _, source := range []string{"runtime", "history"} {
		var result protocol.ToolDetailResult
		require.NoError(t, json.Unmarshal(readFile(t, "examples/ToolDetailResult/"+source+".json"), &result))
		read.Phase = "history"
		assert.Equal(t, source == "history", read.Matches(&result))
		read.Phase = "runtime"
		assert.True(t, read.Matches(&result))
	}
}

func TestDetail_ChecksOuterBindingFirst(t *testing.T) {
	data := readFile(t, "examples/ToolDetailRead/minimal.json")
	raw := strings.ReplaceAll(string(data), `"bindingVersion": 1`, `"bindingVersion": 1.0`)
	_, err := protocol.DecodeCenterToEdge([]byte(raw))
	assert.Equal(t, "/bindingVersion", protocolError(t, err).At)
}
