package protocol_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func TestDecode_FillsTheStructFromTheCheckedValue(t *testing.T) {
	request, err := protocol.Decode[protocol.LoginRequest]("LoginRequest", []byte(`{"password":"first","password":"last"}`))
	require.NoError(t, err)
	assert.Equal(t, protocol.LoginRequest{Password: "last"}, request)

	// encoding/json alone would take this name for "password".
	_, err = protocol.Decode[protocol.LoginRequest]("LoginRequest", []byte(`{"Password":"secret"}`))
	assert.Equal(t, "invalid_message", protocolError(t, err).Reason)
	assert.NotContains(t, err.Error(), "secret")
}

func TestDecode_EveryExampleOfAnObject_KeepsItsContent(t *testing.T) {
	for _, s := range samples(t, "examples") {
		object, err := protocol.Decode[map[string]json.RawMessage](s.definition, s.data)
		if !assert.NoError(t, err, s.name) {
			continue
		}
		out, err := json.Marshal(object)
		require.NoError(t, err)
		// Unknown names, which only the handshake accepts, are left out.
		if s.name != withUnknownNames[0] && s.name != withUnknownNames[1] {
			assert.JSONEq(t, string(s.data), string(out), s.name)
		}
	}
}

// Unknown names could not be left out, and encoding/json would take
// "machineid" for the machine id.
func TestDecode_NameOfAUnion_IsAMistakeInTheProgram(t *testing.T) {
	hello, err := protocol.Decode[protocol.Hello]("EdgeToCenter", []byte(`{"type":"hello","protocolVersion":1,`+
		`"edgeVersion":"0.1.0","machineId":"m1","credential":"c","machineid":"other"}`))
	require.ErrorContains(t, err, "EdgeToCenter")
	assert.Zero(t, hello)

	// It does not look like a fault of the message, whatever the message is.
	_, err = protocol.Decode[protocol.Hello]("EdgeToCenter", []byte(`{`))
	var fault *protocol.Error
	assert.NotErrorAs(t, err, &fault)
}

func TestDecode_Refusals(t *testing.T) {
	for _, tc := range []struct{ name, data, want string }{
		{"not JSON", `{"password":"secret`, "invalid_json"},
		{"another shape", `["secret"]`, "invalid_message at /: type"},
		{"missing field", `{}`, "invalid_message at /: required"},
		{"wrong type", `{"password":7}`, "invalid_message at /password: type"},
	} {
		request, err := protocol.Decode[protocol.LoginRequest]("LoginRequest", []byte(tc.data))
		assert.EqualError(t, protocolError(t, err), tc.want, tc.name)
		assert.Zero(t, request, tc.name)
	}

	_, err := protocol.Decode[protocol.LoginRequest]("NoSuchDefinition", []byte(`{}`))
	assert.ErrorContains(t, err, "NoSuchDefinition")
}

// PostgreSQL stores U+0000 neither in text nor in jsonb.
func TestDecode_RemovesNULFromText(t *testing.T) {
	request, err := protocol.Decode[protocol.LoginRequest]("LoginRequest", []byte(`{"password":"\u0000a\u0000\u0000b\u0000"}`))
	require.NoError(t, err)
	assert.Equal(t, "ab", request.Password)

	// A backslash followed by u0000 is ordinary text.
	request, err = protocol.Decode[protocol.LoginRequest]("LoginRequest", []byte(`{"password":"a\\u0000"}`))
	require.NoError(t, err)
	assert.Equal(t, `a\u0000`, request.Password)

	// The same for messages of the edge program, at any depth.
	m, err := protocol.DecodeEdgeToCenter([]byte(`{"type":"records","sessionId":"s1","records":[` +
		`{"seq":1,"turnId":"t1","at":"2026-01-01T00:00:00.000Z","kind":"approval_requested","body":{` +
		`"approvalId":"a1","toolKind":"edit","title":"","options":[],"detail":{"notes":["x\u0000y"]}}}]}`))
	require.NoError(t, err)
	records := m.(*protocol.Records)
	assert.Equal(t, "s1", records.SessionID)
	assert.JSONEq(t, `{"approvalId":"a1","toolKind":"edit","title":"","options":[],"detail":{"notes":["xy"]}}`,
		string(records.Records[0].Body))
}

func TestDecode_StringOfOnlyNUL_CountsAsEmpty(t *testing.T) {
	_, withNUL := protocol.Decode[protocol.RenameRequest]("RenameRequest", []byte(`{"name":"\u0000"}`))
	_, empty := protocol.Decode[protocol.RenameRequest]("RenameRequest", []byte(`{"name":""}`))
	assert.EqualError(t, withNUL, "invalid_message at /name: minLength")
	assert.Equal(t, empty, withNUL)
	assert.Equal(t, empty, protocol.Validate("RenameRequest", []byte(`{"name":"\u0000"}`)))
}

func TestFormatTime_IsUTCWithMilliseconds(t *testing.T) {
	east := time.FixedZone("east", 8*60*60)
	for _, tc := range []struct {
		time time.Time
		want string
	}{
		{time.Date(2026, 1, 2, 3, 4, 5, 678_999_999, time.UTC), "2026-01-02T03:04:05.678Z"},
		{time.Date(2026, 1, 1, 0, 0, 0, 0, east), "2025-12-31T16:00:00.000Z"},
	} {
		assert.Equal(t, tc.want, protocol.FormatTime(tc.time))
		// It has to match the definition of a timestamp too.
		at, err := json.Marshal(protocol.FormatTime(tc.time))
		require.NoError(t, err)
		assert.NoError(t, protocol.Validate("Timestamp", at))
	}
}

func TestDecode_RejectsNULBeforeCleaningText(t *testing.T) {
	for _, tc := range []struct{ data, at string }{
		{`{"type":"session_info","sessionId":"s\u00001","title":"a\u0000b"}`, "/sessionId"},
		{`{"type":"commands_state","running":[],"seen":[],"unseen":["a","b\u0000c"]}`, "/unseen/1"},
		{`{"type":"command_result","commandId":"c","ok":true,"result":{"resolvedPath":"a\u0000b"}}`, "/result/resolvedPath"},
		{`{"type":"live","sessionId":"s","turnId":"t","event":{"kind":"message_delta","messageId":"a\u0000b","text":"x","offset":0}}`, "/event/messageId"},
		{`{"type":"records","sessionId":"s1","records":[{"seq":1,"turnId":"t","at":"2026-01-01T00:00:00.000Z","kind":"agent_\u0000message","nativeId":"m","body":{"text":"x"}}]}`, "/records/0/kind"},
	} {
		t.Run(tc.at, func(t *testing.T) {
			found := protocolError(t, decodeEdge(tc.data))
			assert.Equal(t, "invalid_message", found.Reason)
			assert.Equal(t, tc.at, found.At)
		})
	}
	assert.Equal(t, "unknown_type", protocolError(t, decodeEdge(`{"type":"session_\u0000info","sessionId":"s"}`)).Reason)
	bad := []byte(`{"paths":["a\u0000b"]}`)
	assert.Equal(t, "/paths/0", protocolError(t, protocol.Validate("ApprovalDetail", bad)).At)
	_, err := protocol.Decode[protocol.ApprovalDetail]("ApprovalDetail", bad)
	assert.Equal(t, "/paths/0", protocolError(t, err).At)
}

func TestDecode_NULNeverReportsUnknownKeys(t *testing.T) {
	err := decodeEdge(`{"type":"session_info","sessionId":"s","secret-key":{"sessionId":"a\u0000b"}}`)
	assert.NotContains(t, protocolError(t, err).Error(), "secret")
	// Unknown fields of a handshake belong to a different version.
	assert.NoError(t, decodeEdge(helloWith(`"later":{"sessionId":"a\u0000b"}`)))
}

func TestValidate_ExtraHandshakeFieldsDoNotUseRecordRules(t *testing.T) {
	for _, extra := range []string{`"sessionId":"s\u00001"`, `"records":[{"kind":"tool_call"}]`} {
		data := []byte(helloWith(extra))
		assert.NoError(t, protocol.Validate("Hello", data))
		assert.NoError(t, protocol.Validate("EdgeToCenter", data))
	}
}

func TestDecode_ConfirmedSeq(t *testing.T) {
	const frame = `{"type":"records","sessionId":"s","records":[{"seq":7,"turnId":"t","at":"2026-01-01T00:00:00.000Z","kind":"notice","body":{"code":"storage_error","message":"retry"}}],"confirmedSeq":`
	_, err := protocol.DecodeEdgeToCenter([]byte(frame + "6}"))
	require.NoError(t, err)
	for _, bad := range []string{"0", "5", "6.0", "6e0", "7", "9007199254740992"} {
		_, err := protocol.DecodeEdgeToCenter([]byte(frame + bad + "}"))
		require.ErrorContains(t, err, "/confirmedSeq")
	}
}
