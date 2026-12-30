package protocol_test

import (
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	pathpkg "path"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// protocolFiles is the shared directory with the definitions and the examples.
var protocolFiles = os.DirFS("../../../protocol")

// sample is one file of the shared examples.
type sample struct {
	name       string // "<definition>/<file without .json>"
	definition string
	data       []byte
}

func readFile(t testing.TB, path string) []byte {
	t.Helper()
	data, err := fs.ReadFile(protocolFiles, path)
	require.NoError(t, err)
	return data
}

func samples(t testing.TB, dir string) []sample {
	t.Helper()
	paths, err := fs.Glob(protocolFiles, dir+"/*/*.json")
	require.NoError(t, err)
	require.NotEmpty(t, paths)
	found := make([]sample, 0, len(paths))
	for _, path := range paths {
		definition := pathpkg.Base(pathpkg.Dir(path))
		name := definition + "/" + strings.TrimSuffix(pathpkg.Base(path), ".json")
		found = append(found, sample{name, definition, readFile(t, path)})
	}
	return found
}

func samplesOf(t testing.TB, definition string) []sample {
	t.Helper()
	all := samples(t, "examples")
	found := slices.DeleteFunc(all, func(s sample) bool { return s.definition != definition })
	require.NotEmpty(t, found, "no example of %s", definition)
	return found
}

// schemaDefinition is what the tests need to know of a definition.
type schemaDefinition struct {
	Type  any `json:"type"`
	OneOf []struct {
		Ref string `json:"$ref"`
	} `json:"oneOf"`
}

func schemaDefinitions(t testing.TB) map[string]schemaDefinition {
	t.Helper()
	all := map[string]schemaDefinition{}
	paths, err := fs.Glob(protocolFiles, "schema/*.schema.json")
	require.NoError(t, err)
	for _, path := range paths {
		var file struct {
			Defs map[string]schemaDefinition `json:"$defs"`
		}
		require.NoError(t, json.Unmarshal(readFile(t, path), &file))
		maps.Copy(all, file.Defs)
	}
	require.NotEmpty(t, all)
	return all
}

// leaves reads the schemas and lists the members of a union, with nested unions
// (Command) expanded.
func leaves(t testing.TB, union string) []string {
	t.Helper()
	all := schemaDefinitions(t)
	var expand func(string) []string
	expand = func(name string) []string {
		if len(all[name].OneOf) == 0 {
			return []string{name}
		}
		var members []string
		for _, branch := range all[name].OneOf {
			members = append(members, expand(branch.Ref[strings.LastIndex(branch.Ref, "/")+1:])...)
		}
		return members
	}
	require.NotEmpty(t, all[union].OneOf, "%s is not a union", union)
	return expand(union)
}

// direction is one way of the connection between the edge and the center.
type direction struct {
	union     string
	roundTrip func([]byte) (any, []byte, error) // decodes and encodes again
	decode    func([]byte) error
}

var directions = []direction{
	{
		union: "EdgeToCenter",
		roundTrip: func(data []byte) (any, []byte, error) {
			m, err := protocol.DecodeEdgeToCenter(data)
			if err != nil {
				return nil, nil, err
			}
			out, err := protocol.EncodeEdgeToCenter(m)
			return m, out, err
		},
		decode: func(data []byte) error {
			_, err := protocol.DecodeEdgeToCenter(data)
			return err
		},
	},
	{
		union: "CenterToEdge",
		roundTrip: func(data []byte) (any, []byte, error) {
			m, err := protocol.DecodeCenterToEdge(data)
			if err != nil {
				return nil, nil, err
			}
			out, err := protocol.EncodeCenterToEdge(m)
			return m, out, err
		},
		decode: func(data []byte) error {
			_, err := protocol.DecodeCenterToEdge(data)
			return err
		},
	},
}

func decodeEdge(data string) error { return directions[0].decode([]byte(data)) }

func protocolError(t testing.TB, err error) *protocol.Error {
	t.Helper()
	var found *protocol.Error
	require.ErrorAs(t, err, &found)
	return found
}

func TestExamples_ValidOnes_PassValidation(t *testing.T) {
	for _, s := range samples(t, "examples") {
		assert.NoError(t, protocol.Validate(s.definition, s.data), s.name)
	}
}

func TestExamples_InvalidOnes_AreRejected(t *testing.T) {
	for _, s := range samples(t, "examples-invalid") {
		var file struct {
			Value json.RawMessage `json:"value"`
		}
		require.NoError(t, json.Unmarshal(s.data, &file), s.name)
		var found *protocol.Error
		if assert.ErrorAs(t, protocol.Validate(s.definition, file.Value), &found, s.name) {
			assert.Equal(t, "invalid_message", found.Reason, s.name)
		}
	}
}

// The handshake accepts unknown names, which are left out when decoding.
var withUnknownNames = []string{
	"Hello/newer-version-with-unknown-field",
	"HelloRejected/newer-version-with-unknown-field",
}

func TestDecodeEncode_KeepsEveryField(t *testing.T) {
	for _, d := range directions {
		for _, definition := range leaves(t, d.union) {
			for _, s := range samplesOf(t, definition) {
				if slices.Contains(withUnknownNames, s.name) {
					continue
				}
				_, out, err := d.roundTrip(s.data)
				if assert.NoError(t, err, s.name) {
					assert.JSONEq(t, string(s.data), string(out), s.name)
				}
			}
		}
	}
}

func TestDecode_HelloFromNewerVersion(t *testing.T) {
	data := readFile(t, "examples/Hello/newer-version-with-unknown-field.json")
	m, err := protocol.DecodeEdgeToCenter(data)
	require.NoError(t, err)
	require.IsType(t, &protocol.Hello{}, m)
	assert.Greater(t, m.(*protocol.Hello).ProtocolVersion, protocol.Version)
}

func TestDecode_HelloRejectedFromNewerVersion(t *testing.T) {
	data := readFile(t, "examples/HelloRejected/newer-version-with-unknown-field.json")
	m, err := protocol.DecodeCenterToEdge(data)
	require.NoError(t, err)
	require.IsType(t, &protocol.HelloRejected{}, m)
	rejected := m.(*protocol.HelloRejected)
	assert.Equal(t, protocol.HelloRejectedReasonProtocolMismatch, rejected.Reason)
	require.NotNil(t, rejected.RequiredProtocolVersion)
	assert.Greater(t, *rejected.RequiredProtocolVersion, protocol.Version)
}

func TestDecode_EveryMemberOfTheUnionIsRegistered(t *testing.T) {
	commands := leaves(t, "Command")
	for _, d := range directions {
		for _, definition := range leaves(t, d.union) {
			want := definition
			if slices.Contains(commands, definition) {
				want = "Command"
			}
			m, _, err := d.roundTrip(samplesOf(t, definition)[0].data)
			if assert.NoError(t, err, definition) {
				assert.Equal(t, want, reflect.TypeOf(m).Elem().Name(), definition)
			}
		}
	}
}

func TestDecode_RejectsAndNamesTheReason(t *testing.T) {
	for _, tc := range []struct{ name, data, reason string }{
		{"not json", `{`, "invalid_json"},
		{"nothing", ``, "invalid_json"},
		{"two values", `{} {}`, "invalid_json"},
		{"not an object", `[]`, "unknown_type"},
		{"null", `null`, "unknown_type"},
		{"no type", `{}`, "unknown_type"},
		{"a type that is not a string", `{"type":1}`, "unknown_type"},
		{"a type that is a built-in property name", `{"type":"constructor"}`, "unknown_type"},
		{"a type from the other direction", `{"type":"hello_ok","serverVersion":"0.1.0"}`, "unknown_type"},
		{"a missing field", `{"type":"hello","protocolVersion":1}`, "invalid_message"},
	} {
		assert.Equal(t, tc.reason, protocolError(t, decodeEdge(tc.data)).Reason, tc.name)
	}
}

func TestDecode_ErrorPositions(t *testing.T) {
	var cases []struct {
		Name      string          `json:"name"`
		Direction string          `json:"direction"`
		Message   json.RawMessage `json:"message"`
		Reason    string          `json:"reason"`
		At        string          `json:"at"`
	}
	require.NoError(t, json.Unmarshal(readFile(t, "error-positions.json"), &cases))
	require.NotEmpty(t, cases)
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			i := slices.IndexFunc(directions, func(d direction) bool { return d.union == tc.Direction })
			require.GreaterOrEqual(t, i, 0, "unknown direction %q", tc.Direction)
			// The libraries visit the fields of an object in no fixed order.
			for range 20 {
				found := protocolError(t, directions[i].decode(tc.Message))
				require.Equal(t, tc.Reason, found.Reason)
				require.Equal(t, tc.At, found.At)
				require.NotContains(t, found.Error(), "secret")
			}
		})
	}
}

func TestDecode_ErrorHidesContent(t *testing.T) {
	err := decodeEdge(`{"type":"records","sessionId":"s1","records":[{"seq":1,"turnId":"t1",` +
		`"at":"secret-in-at","kind":"agent_message","body":{"text":"secret-in-text"},"secret-key":1}]}`)
	found := protocolError(t, err)
	assert.True(t, strings.HasPrefix(found.At, "/records/0"), found.At)
	assert.NotContains(t, found.Error(), "secret")
	assert.NoError(t, errors.Unwrap(found))

	syntax := protocolError(t, decodeEdge("secret"))
	assert.Equal(t, "invalid_json", syntax.Error())
}

func TestError_Text(t *testing.T) {
	assert.Equal(t, "invalid_message at /records/0/body: required",
		decodeEdge(`{"type":"records","sessionId":"s1","records":[{"seq":1,"turnId":"t1",`+
			`"at":"2026-01-01T00:00:00.000Z","kind":"turn_end","body":{}}]}`).Error())
	assert.Equal(t, "invalid_message at /: required", decodeEdge(`{"type":"live"}`).Error())
	assert.Equal(t, "unknown_type", decodeEdge(`{}`).Error())
}

// encoding/json matches names without regard to case; the schema does not.
func TestDecode_RejectsWronglyCasedNames(t *testing.T) {
	assert.Equal(t, "unknown_type",
		protocolError(t, decodeEdge(`{"Type":"session_info","sessionId":"s1"}`)).Reason)
	for _, data := range []string{
		`{"type":"session_info","SessionId":"s1"}`,
		`{"type":"session_info","sessionId":"s1","SessionId":"s2"}`,
	} {
		assert.Equal(t, "invalid_message", protocolError(t, decodeEdge(data)).Reason, data)
	}
}

// The handshake accepts unknown names, also ones that differ from a known name
// only in case. They must not reach the field.
func TestDecode_UnknownNameDoesNotFillAKnownField(t *testing.T) {
	m, err := protocol.DecodeEdgeToCenter([]byte(`{"type":"hello","protocolVersion":1,"edgeVersion":"0.1.0",` +
		`"machineId":"m1","credential":"c","MachineId":"other","ProtocolVersion":"two","Credential":"x"}`))
	require.NoError(t, err)
	assert.Equal(t, &protocol.Hello{
		Type: protocol.HelloTypeHello, ProtocolVersion: 1, EdgeVersion: "0.1.0", MachineID: "m1", Credential: "c",
	}, m)
}

// As in JavaScript, the last of two equal names counts, and nothing of the
// earlier value remains.
func TestDecode_RepeatedNameKeepsOnlyTheLastValue(t *testing.T) {
	m, err := protocol.DecodeEdgeToCenter([]byte(`{"type":"session_info","sessionId":7,"sessionId":"s1",` +
		`"options":{"model":{"current":"a","choices":[]},"effort":null,"mode":null},` +
		`"options":{"model":null,"effort":null,"mode":null}}`))
	require.NoError(t, err)
	assert.Equal(t, &protocol.SessionInfo{
		Type: protocol.SessionInfoTypeSessionInfo, SessionID: "s1", Options: &protocol.SessionOptions{},
	}, m)
}

func TestDecode_RejectsInvalidUTF8(t *testing.T) {
	err := decodeEdge("{\"type\":\"session_info\",\"sessionId\":\"s\xff\"}")
	assert.Equal(t, "invalid_json", protocolError(t, err).Reason)
}

// The schema counts 1.0 and 1e3 as integers; a Go int cannot take them.
func TestDecode_IntegerThatGoCannotHold(t *testing.T) {
	for _, seq := range []string{"1.0", "1e3", "1e30", "99999999999999999999"} {
		err := decodeEdge(`{"type":"records","sessionId":"s1","records":[{"seq":` + seq + `,"turnId":"t1",` +
			`"at":"2026-01-01T00:00:00.000Z","kind":"notice","body":{"code":"internal","message":"m"}}]}`)
		assert.Equal(t, "invalid_message", protocolError(t, err).Reason, seq)
	}
	// An exponent that the number library refuses must not make it panic.
	err := decodeEdge(`{"type":"live","sessionId":"s1","turnId":"t1",` +
		`"event":{"kind":"usage","used":1e1000000000,"size":-1e1000000000}}`)
	assert.Equal(t, "invalid_message", protocolError(t, err).Reason)
}

// Without the limit the schema library needs milliseconds for 1e999999 and
// seconds for a number of millions of digits, also before the machine is known.
func TestDecode_RefusesOutsizedNumbers(t *testing.T) {
	hello := func(version, more string) string {
		return `{"type":"hello","protocolVersion":` + version +
			`,"edgeVersion":"0.1.0","machineId":"m1","credential":"c"` + more + `}`
	}
	long := strings.Repeat("9", 65)
	for _, data := range []string{
		hello("1e999999", ""),
		hello("1E+0001", ""),
		hello(long, ""),
		hello("1", `,"later":[{"x":-1e-999999}]`),
		hello("1", `,"later":`+long),
	} {
		assert.EqualError(t, decodeEdge(data), "invalid_message at /: number", data)
	}
	assert.NoError(t, decodeEdge(hello("1", `,"later":[1e999,`+long[1:]+`]`)))
}

// joined writes n copies of item as the content of a JSON list.
func joined(item string, n int) string { return strings.TrimSuffix(strings.Repeat(item+",", n), ",") }

func unseenCommands(n int) string {
	return `{"type":"commands_state","seen":[],"running":[],"unseen":[` + joined(`"c"`, n) + `]}`
}

// approvals builds a records message with one approval record per entry, each
// with that many diffs. Records and diffs are the only items of its lists.
func approvals(diffs ...int) string {
	records := make([]string, len(diffs))
	for i, n := range diffs {
		records[i] = `{"seq":1,"turnId":"t1","at":"2026-01-01T00:00:00.000Z","kind":"approval_requested",` +
			`"body":{"approvalId":"a1","toolKind":"edit","title":"t","options":[],"detail":{"diffs":[` +
			joined(`{"path":"p","oldText":null,"newText":""}`, n) + `]}}}`
	}
	return `{"type":"records","sessionId":"s1","records":[` + strings.Join(records, ",") + `]}`
}

func helloWith(field string) string {
	return `{"type":"hello","protocolVersion":1,"edgeVersion":"0.1.0","machineId":"m1","credential":"c",` + field + `}`
}

// The schema library collects every fault, gigabytes for a message full of bad
// items, so the items of all lists of a message are limited together.
func TestDecode_LimitsTheItemsOfAllLists(t *testing.T) {
	const tooMany = "invalid_message at /: items"
	nine := []int{999, 999, 999, 999, 999, 999, 999, 999, 999} // and the tenth
	for _, tc := range []struct{ name, within, beyond string }{
		{"one list", unseenCommands(10_000), unseenCommands(10_001)},
		{
			"diffs spread over records",
			approvals(append(slices.Clone(nine), 999)...),
			approvals(append(slices.Clone(nine), 1000)...),
		},
		{
			"an unknown field of hello",
			helloWith(`"later":{"x":[` + joined("0", 10_000) + `]}`),
			helloWith(`"later":{"x":[` + joined("0", 10_001) + `]}`),
		},
		{
			"lists in lists",
			helloWith(`"later":[` + joined(`[0,0,0,0]`, 2000) + `]`),
			helloWith(`"later":[` + joined(`[0,0,0,0]`, 2000) + `,0]`),
		},
	} {
		assert.NoError(t, decodeEdge(tc.within), tc.name)
		assert.EqualError(t, decodeEdge(tc.beyond), tooMany, tc.name)
		found := protocolError(t, decodeEdge(tc.beyond))
		assert.Equal(t, "invalid_message", found.Reason, tc.name)
		assert.Empty(t, found.At, tc.name)
	}
	assert.EqualError(t, protocol.Validate("SessionList", []byte(`{"items":[`+joined("0", 10_001)+`]}`)), tooMany)
}

// A message that breaks both limits is always reported the same way, although
// the fields of an object are walked in no fixed order.
func TestDecode_TooManyItemsBeforeAnOutsizedNumber(t *testing.T) {
	data := helloWith(`"a":1e999999,"b":[` + joined("0", 10_001) + `],"c":1e999999`)
	for range 20 {
		require.EqualError(t, decodeEdge(data), "invalid_message at /: items")
	}
}

// The largest message the server reads, made of bad items, took more than 9 GB
// before the limit.
func TestDecode_RefusesAHugeListCheaply(t *testing.T) {
	data := []byte(`{"type":"records","sessionId":"s1","records":[` + joined("0", (2<<20)-64) + `]}`)
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, err := protocol.DecodeEdgeToCenter(data)
	runtime.ReadMemStats(&after)
	assert.EqualError(t, err, "invalid_message at /: items")
	assert.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(1<<30))
}

func TestEncode_RefusesAnInvalidMessage(t *testing.T) {
	out, err := protocol.EncodeCenterToEdge(&protocol.RecordsAck{})
	assert.Error(t, err)
	assert.Nil(t, out)

	out, err = protocol.EncodeEdgeToCenter(&protocol.Records{Type: protocol.RecordsTypeRecords, SessionID: "s1"})
	assert.Error(t, err)
	assert.Nil(t, out)

	var none *protocol.Watch
	_, err = protocol.EncodeCenterToEdge(none)
	assert.Error(t, err)
	_, err = protocol.EncodeCenterToEdge(nil)
	assert.Error(t, err)
}

// The "type" is a field that the caller fills, and could name another message.
func TestEncode_RefusesTheTypeOfAnotherMessage(t *testing.T) {
	_, err := protocol.EncodeCenterToEdge(&protocol.CommandResultAck{Type: "session_gone", CommandID: "c1"})
	assert.Equal(t, "invalid_message", protocolError(t, err).Reason)
}

func TestEncode_RefusesParamsThatAreNotJSON(t *testing.T) {
	_, err := protocol.EncodeCenterToEdge(&protocol.Command{
		Type: "command", CommandID: "c1", Kind: protocol.CommandKindCancel, Params: json.RawMessage("secret"),
	})
	found := protocolError(t, err)
	assert.Equal(t, "invalid_json", found.Error())
}

func TestEncode_KeepsHTMLCharactersShort(t *testing.T) {
	out, err := protocol.EncodeCenterToEdge(&protocol.Command{
		Type: "command", CommandID: "<c&1>", Kind: protocol.CommandKindCheckDir,
		Params: json.RawMessage(`{"path":"/a<b>&c"}`),
	})
	require.NoError(t, err)
	assert.Equal(t, `{"type":"command","commandId":"<c&1>","kind":"check_dir","params":{"path":"/a<b>&c"}}`, string(out))
}

// quoting is a value whose own error has the content in it.
type quoting struct{}

func (quoting) MarshalJSON() ([]byte, error) { return nil, errors.New("my secret") }

func TestMarshal(t *testing.T) {
	data, err := protocol.Marshal(map[string]string{"text": "<b>&"})
	require.NoError(t, err)
	assert.Equal(t, `{"text":"<b>&"}`, string(data), "neither escaped nor with a line break at the end")

	_, err = protocol.Marshal([]any{quoting{}})
	assert.EqualError(t, err, "encode a []interface {}: *json.MarshalerError", "it gets into the log")
}

func TestValidate_PositionsInWebDefinitions(t *testing.T) {
	record := `{"id":1,"turnId":"t1","at":"2026-01-01T00:00:00.000Z","kind":"turn_end","body":{}}`
	for _, tc := range []struct{ definition, data, at string }{
		{"RecordPage", `{"records":[` + record + `],"hasMore":false}`, "/records/0/body"},
		{"RecordPush", `{"type":"record","sessionId":"s1","record":` + record + `}`, "/record/body"},
		{"LivePush", `{"type":"live","sessionId":"s1","turnId":"t1","event":null}`, "/event"},
		{"RecordPage", `{"records":"secret","hasMore":false}`, "/records"},
		{"RecordPage", `[]`, ""},
		{"LoginRequest", `{"password":1}`, "/password"},
	} {
		found := protocolError(t, protocol.Validate(tc.definition, []byte(tc.data)))
		assert.Equal(t, "invalid_message", found.Reason, tc.data)
		assert.Equal(t, tc.at, found.At, tc.data)
	}
	assert.Equal(t, "invalid_json", protocolError(t, protocol.Validate("LoginRequest", []byte("secret"))).Reason)
}

func TestValidate_UnknownDefinition(t *testing.T) {
	err := protocol.Validate("NoSuchDefinition", []byte(`{}`))
	require.ErrorContains(t, err, "NoSuchDefinition")
	var found *protocol.Error
	assert.NotErrorAs(t, err, &found)
}

func TestVersion_MatchesTheFile(t *testing.T) {
	text := strings.TrimSpace(string(readFile(t, "PROTOCOL_VERSION")))
	assert.Equal(t, text, strconv.Itoa(protocol.Version))
	hello, err := protocol.Decode[protocol.Hello]("Hello", readFile(t, "examples/Hello/minimal.json"))
	require.NoError(t, err)
	assert.Equal(t, protocol.Version, hello.ProtocolVersion)
}

// The generated type of the body or the params of each kind.
var (
	durableBodies = map[string]any{
		"agent_message":      protocol.AgentMessageBody{},
		"approval_requested": protocol.ApprovalRequestedBody{},
		"approval_resolved":  protocol.ApprovalResolvedBody{},
		"turn_end":           protocol.TurnEndBody{},
		"notice":             protocol.NoticeBody{},
		"tool_tracking":      protocol.ToolTrackingBody{},
		"tool_call":          protocol.ToolCallBody{},
		"tool_update":        protocol.ToolCallBody{},
		"tool_scope":         protocol.ToolScopeBody{},
		"approval_link":      protocol.ApprovalLinkBody{},
	}
	timelineBodies = map[string]any{
		"user_message":  protocol.UserMessageBody{},
		"agent_message": protocol.AgentMessageBody{},
		"approval":      protocol.ApprovalBody{},
		"turn_end":      protocol.TurnEndBody{},
		"notice":        protocol.NoticeBody{},
	}
	commandParams = map[protocol.CommandKind]any{
		protocol.CommandKindCheckDir:       protocol.CheckDirParams{},
		protocol.CommandKindListOptions:    protocol.ListOptionsParams{},
		protocol.CommandKindPrompt:         protocol.PromptParams{},
		protocol.CommandKindCancel:         protocol.CancelParams{},
		protocol.CommandKindAnswerApproval: protocol.AnswerApprovalParams{},
		protocol.CommandKindSetOption:      protocol.SetOptionParams{},
		protocol.CommandKindCloseSession:   protocol.CloseSessionParams{},
	}
)

// assertKeeps decodes data into a new value of the type of zero and expects
// encoding it to give the same JSON.
func assertKeeps(t *testing.T, zero any, data []byte, name string) {
	t.Helper()
	target := reflect.New(reflect.TypeOf(zero)).Interface()
	require.NoError(t, json.Unmarshal(data, target), name)
	out, err := json.Marshal(target)
	require.NoError(t, err, name)
	assert.JSONEq(t, string(data), string(out), name)
}

func TestUnionPayloads_DecodeIntoTheirGeneratedTypes(t *testing.T) {
	for _, definition := range leaves(t, "DurableRecord") {
		for _, s := range samplesOf(t, definition) {
			var record protocol.DurableRecord
			require.NoError(t, json.Unmarshal(s.data, &record), s.name)
			require.Contains(t, durableBodies, record.Kind, s.name)
			assertKeeps(t, durableBodies[record.Kind], record.Body, s.name)
			assertKeeps(t, protocol.DurableRecord{}, s.data, s.name)
		}
	}
	for _, definition := range leaves(t, "TimelineRecord") {
		for _, s := range samplesOf(t, definition) {
			var record protocol.TimelineRecord
			require.NoError(t, json.Unmarshal(s.data, &record), s.name)
			require.Contains(t, timelineBodies, record.Kind, s.name)
			assertKeeps(t, timelineBodies[record.Kind], record.Body, s.name)
			assertKeeps(t, protocol.TimelineRecord{}, s.data, s.name)
		}
	}
	for _, definition := range leaves(t, "Command") {
		for _, s := range samplesOf(t, definition) {
			var command protocol.Command
			require.NoError(t, json.Unmarshal(s.data, &command), s.name)
			require.Contains(t, commandParams, command.Kind, s.name)
			assertKeeps(t, commandParams[command.Kind], command.Params, s.name)
		}
	}
	assert.Len(t, durableBodies, len(leaves(t, "DurableRecord")))
	assert.Len(t, timelineBodies, len(leaves(t, "TimelineRecord")))
	assert.Len(t, commandParams, len(leaves(t, "Command")))
}

// goTypes names the Go type of every object definition. Those without a type of
// their own, the forms of a command and of a record, go through their carrier.
var goTypes = map[string]any{
	"PageWindow":                 protocol.PageWindow{},
	"HistoryQuery":               protocol.HistoryQuery{},
	"WindowQuery":                protocol.WindowQuery{},
	"ToolLocation":               protocol.ToolLocation{},
	"ApprovalLocation":           protocol.ApprovalLocation{},
	"ToolOverview":               protocol.ToolOverview{},
	"HistoryUserMessage":         protocol.HistoryUserMessage{},
	"HistoryAgentMessage":        protocol.HistoryAgentMessage{},
	"HistoryNotice":              protocol.HistoryNotice{},
	"HistoryTurnEnd":             protocol.HistoryTurnEnd{},
	"ToolRow":                    protocol.ToolRow{},
	"ApprovalRow":                protocol.ApprovalRow{},
	"SegmentSummary":             protocol.SegmentSummary{},
	"SegmentRow":                 protocol.SegmentRow{},
	"TurnOutcome":                protocol.TurnOutcome{},
	"TurnCoverage":               protocol.TurnCoverage{},
	"ChangeCursor":               protocol.ChangeCursor{},
	"ChangesQuery":               protocol.ChangesQuery{},
	"HistoryPage":                protocol.HistoryPage{},
	"SegmentPage":                protocol.SegmentPage{},
	"PendingPage":                protocol.PendingPage{},
	"ChangesPage":                protocol.ChangesPage{},
	"PromptRequestV2":            protocol.PromptRequestV2{},
	"CancelRequestV2":            protocol.CancelRequestV2{},
	"AnswerApprovalRequestV2":    protocol.AnswerApprovalRequestV2{},
	"AnswerApprovalResponseV2":   protocol.AnswerApprovalResponseV2{},
	"SetOptionRequestV2":         protocol.SetOptionRequestV2{},
	"ToolDetailReadRequest":      protocol.ToolDetailReadRequest{},
	"SubscribedPushV2":           protocol.SubscribedPushV2{},
	"TimelineChangedPush":        protocol.TimelineChangedPush{},
	"AgentMessageBody":           protocol.AgentMessageBody{},
	"AgentMessageRecord":         protocol.DurableRecord{},
	"AgentMessageTimelineRecord": protocol.TimelineRecord{},
	"AgentStatus":                protocol.AgentStatus{},
	"AnswerApprovalCommand":      protocol.Command{},
	"AnswerApprovalParams":       protocol.AnswerApprovalParams{},
	"AnswerApprovalRequest":      protocol.AnswerApprovalRequest{},
	"ApprovalBody":               protocol.ApprovalBody{},
	"ApprovalDetail":             protocol.ApprovalDetail{},
	"ApprovalLinkBody":           protocol.ApprovalLinkBody{},
	"ApprovalLinkRecord":         protocol.DurableRecord{},
	"ApprovalOption":             protocol.ApprovalOption{},
	"ApprovalPush":               protocol.ApprovalPush{},
	"ApprovalRequestedBody":      protocol.ApprovalRequestedBody{},
	"ApprovalRequestedRecord":    protocol.DurableRecord{},
	"ApprovalResolvedBody":       protocol.ApprovalResolvedBody{},
	"ApprovalResolvedRecord":     protocol.DurableRecord{},
	"ApprovalState":              protocol.ApprovalState{},
	"ApprovalTimelineRecord":     protocol.TimelineRecord{},
	"CancelCommand":              protocol.Command{},
	"CancelParams":               protocol.CancelParams{},
	"CancelRequest":              protocol.CancelRequest{},
	"ChangePasswordRequest":      protocol.ChangePasswordRequest{},
	"CheckDirCommand":            protocol.Command{},
	"CheckDirParams":             protocol.CheckDirParams{},
	"CheckDirResult":             protocol.CheckDirResult{},
	"Choice":                     protocol.Choice{},
	"ChosenOptions":              protocol.ChosenOptions{},
	"CloseSessionCommand":        protocol.Command{},
	"CloseSessionParams":         protocol.CloseSessionParams{},
	"CommandAccepted":            protocol.CommandAccepted{},
	"CommandPush":                protocol.CommandPush{},
	"CommandResult":              protocol.CommandResult{},
	"CommandResultAck":           protocol.CommandResultAck{},
	"CommandState":               protocol.CommandState{},
	"CommandsPending":            protocol.CommandsPending{},
	"CommandsState":              protocol.CommandsState{},
	"CreateProjectRequest":       protocol.CreateProjectRequest{},
	"CreateSessionRequest":       protocol.CreateSessionRequest{},
	"CreatedEnrollCode":          protocol.CreatedEnrollCode{},
	"EnrollCode":                 protocol.EnrollCode{},
	"EnrollCodeList":             protocol.EnrollCodeList{},
	"EnrollRequest":              protocol.EnrollRequest{},
	"EnrollResponse":             protocol.EnrollResponse{},
	"ErrorBody":                  protocol.ErrorBody{},
	"ErrorDetail":                protocol.ErrorDetail{},
	"FileDiff":                   protocol.FileDiff{},
	"Hello":                      protocol.Hello{},
	"HelloOK":                    protocol.HelloOK{},
	"HelloRejected":              protocol.HelloRejected{},
	"KeepalivePush":              protocol.KeepalivePush{},
	"ListOptionsCommand":         protocol.Command{},
	"ListOptionsParams":          protocol.ListOptionsParams{},
	"ListOptionsResult":          protocol.ListOptionsResult{},
	"Live":                       protocol.Live{},
	"LivePush":                   protocol.LivePush{},
	"LoginRequest":               protocol.LoginRequest{},
	"Machine":                    protocol.Machine{},
	"MachineList":                protocol.MachineList{},
	"MachineOS":                  protocol.MachineOS{},
	"MachinePush":                protocol.MachinePush{},
	"MachineRemovedPush":         protocol.MachineRemovedPush{},
	"MachineStatus":              protocol.MachineStatus{},
	"Me":                         protocol.Me{},
	"MessageDeltaEvent":          protocol.MessageDeltaEvent{},
	"NoticeBody":                 protocol.NoticeBody{},
	"NoticeRecord":               protocol.DurableRecord{},
	"NoticeTimelineRecord":       protocol.TimelineRecord{},
	"OptionChoice":               protocol.OptionChoice{},
	"Project":                    protocol.Project{},
	"ProjectList":                protocol.ProjectList{},
	"PromptCommand":              protocol.Command{},
	"PromptParams":               protocol.PromptParams{},
	"PromptRequest":              protocol.PromptRequest{},
	"PromptResponse":             protocol.PromptResponse{},
	"PromptResult":               protocol.PromptResult{},
	"RecordPage":                 protocol.RecordPage{},
	"RecordPush":                 protocol.RecordPush{},
	"RecordRejection":            protocol.RecordRejection{},
	"Records":                    protocol.Records{},
	"RecordsAck":                 protocol.RecordsAck{},
	"RecordsPaused":              protocol.RecordsPaused{},
	"RenameRequest":              protocol.RenameRequest{},
	"SeenCommand":                protocol.SeenCommand{},
	"Session":                    protocol.Session{},
	"SessionGone":                protocol.SessionGone{},
	"SessionInfo":                protocol.SessionInfo{},
	"SessionList":                protocol.SessionList{},
	"SessionOptions":             protocol.SessionOptions{},
	"SessionPush":                protocol.SessionPush{},
	"SessionRemovedPush":         protocol.SessionRemovedPush{},
	"SetOptionCommand":           protocol.Command{},
	"SetOptionParams":            protocol.SetOptionParams{},
	"SetOptionRequest":           protocol.SetOptionRequest{},
	"SetOptionResult":            protocol.SetOptionResult{},
	"Subscribe":                  protocol.Subscribe{},
	"SubscribedPush":             protocol.SubscribedPush{},
	"ToolContentBlock":           protocol.ToolContentBlock{},
	"ToolDetail":                 protocol.ToolDetail{},
	"ToolDetailCancel":           protocol.ToolDetailCancel{},
	"ToolDetailRead":             protocol.ToolDetailRead{},
	"ToolDetailResponse":         protocol.ToolDetailResponse{},
	"ToolDetailResult":           protocol.ToolDetailResult{},
	"ToolReader":                 protocol.ToolReader{},
	"ToolReaderCapability":       protocol.ToolReaderCapability{},
	"ToolCallBody":               protocol.ToolCallBody{},
	"ToolCallRecord":             protocol.DurableRecord{},
	"ToolRef":                    protocol.ToolRef{},
	"ToolScopeBody":              protocol.ToolScopeBody{},
	"ToolScopeRecord":            protocol.DurableRecord{},
	"ToolSummary":                protocol.ToolSummary{},
	"ToolTrackingBody":           protocol.ToolTrackingBody{},
	"ToolTrackingRecord":         protocol.DurableRecord{},
	"ToolUpdateRecord":           protocol.DurableRecord{},
	"Turn":                       protocol.Turn{},
	"TurnEndBody":                protocol.TurnEndBody{},
	"TurnEndRecord":              protocol.DurableRecord{},
	"TurnEndTimelineRecord":      protocol.TimelineRecord{},
	"TurnPush":                   protocol.TurnPush{},
	"Unsubscribe":                protocol.Unsubscribe{},
	"UpdateSessionRequest":       protocol.UpdateSessionRequest{},
	"Usage":                      protocol.Usage{},
	"UsageEvent":                 protocol.UsageEvent{},
	"UserMessageBody":            protocol.UserMessageBody{},
	"UserMessageTimelineRecord":  protocol.TimelineRecord{},
	"Watch":                      protocol.Watch{},
}

// Every message and every request and response of the web interface must survive
// the Go types: decoded and encoded again, nothing is lost or added.
func TestGoTypes_KeepEveryExample(t *testing.T) {
	var objects []string
	for name, def := range schemaDefinitions(t) {
		if def.Type == "object" {
			objects = append(objects, name)
		}
	}
	require.ElementsMatch(t, objects, slices.Collect(maps.Keys(goTypes)),
		"goTypes must list exactly the object definitions")

	for _, s := range samples(t, "examples") {
		if slices.Contains(withUnknownNames, s.name) {
			continue
		}
		require.Contains(t, goTypes, s.definition, s.name)
		assertKeeps(t, goTypes[s.definition], s.data, s.name)
	}
	for _, name := range objects {
		samplesOf(t, name) // fails when there is none
	}
}

// A live event is passed on with its content unchanged.
func TestLiveEvent_IsKeptAsJSON(t *testing.T) {
	for _, definition := range leaves(t, "LiveEvent") {
		for _, s := range samplesOf(t, definition) {
			assertKeeps(t, protocol.LiveEvent{}, s.data, s.name)
		}
	}
}

func FuzzDecodeEdgeToCenter(f *testing.F) {
	for _, s := range samples(f, "examples") {
		f.Add(s.data)
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		m, err := protocol.DecodeEdgeToCenter(data)
		if err == nil {
			require.NotNil(t, m)
			return
		}
		require.Nil(t, m)
		require.IsType(t, &protocol.Error{}, err)
	})
}

func TestDecode_LimitsUTF8FrameBytes(t *testing.T) {
	for i, raw := range []string{
		`{"type":"session_info","sessionId":"s1","title":"中"}`,
		`{"type":"session_gone","sessionId":"中"}`,
	} {
		frame := raw + strings.Repeat(" ", (4<<20)-len(raw))
		require.NoError(t, directions[i].decode([]byte(frame)))
		assert.EqualError(t, directions[i].decode([]byte(frame+" ")), "invalid_message at /: bytes")
	}
}

func TestDecode_ToolSummaryPathBytes(t *testing.T) {
	path := strings.Repeat("中", 170) + "ab"
	for _, kind := range []string{"tool_call", "tool_update"} {
		t.Run(kind, func(t *testing.T) {
			summary := func(file string) string {
				return `{"action":"read_file","status":"running","runtime":"unknown","history":"unknown","path":"` + file + `"}`
			}
			record := func(file string) string {
				return `{"seq":1,"turnId":"t1","eventId":"event_01","at":"2026-01-01T00:00:00.000Z","kind":"` + kind +
					`","body":{"callKey":"call_01","summary":` + summary(file) + `}}`
			}
			message := func(file string) string {
				return `{"type":"records","sessionId":"s1","records":[` + record(file) + `]}`
			}
			require.NoError(t, decodeEdge(message(path)))
			for _, bad := range []string{path + "x", `a\u0000b`, `a\u202eb`, "../a", "/a", "a//b", "a\\ud800", "a\\ufffd"} {
				assert.Equal(t, "/records/0/body/summary/path", protocolError(t, decodeEdge(message(bad))).At)
				assert.Error(t, protocol.Validate("DurableRecord", []byte(record(bad))))
				assert.Error(t, protocol.Validate("ToolSummary", []byte(summary(bad))))
			}
		})
	}
	// Earlier paths are unrelated to summaries.
	assert.NoError(t, protocol.Validate("FileDiff", []byte(`{"path":"/`+path+`","oldText":null,"newText":""}`)))
	assert.NoError(t, protocol.Validate("CheckDirParams", []byte(`{"path":"/`+path+`"}`)))
}

func TestDecode_RecordsAckBoundsAndOrder(t *testing.T) {
	ack := func(acked string, seqs ...string) []byte {
		var rejected []string
		for _, seq := range seqs {
			rejected = append(rejected, `{"seq":`+seq+`,"reason":"invalid_record"}`)
		}
		data := `{"type":"records_ack","sessionId":"s1","ackedSeq":` + acked
		if len(rejected) != 0 {
			data += `,"rejected":[` + strings.Join(rejected, ",") + `]`
		}
		return []byte(data + `}`)
	}
	for _, data := range [][]byte{ack("3"), ack("3", "1", "3")} {
		_, out, err := directions[1].roundTrip(data)
		require.NoError(t, err)
		assert.JSONEq(t, string(data), string(out))
	}
	for _, tc := range []struct {
		data []byte
		at   string
	}{
		{ack("0"), "/ackedSeq"}, {ack("1.0"), "/ackedSeq"}, {ack("1e3"), "/ackedSeq"},
		{ack("9007199254740992"), "/ackedSeq"},
		{ack("3", "0"), "/rejected/0/seq"}, {ack("3", "2.0"), "/rejected/0/seq"},
		{ack("3", "1", "4"), "/rejected/1/seq"}, {ack("3", "2", "1"), "/rejected/1/seq"},
		{ack("3", "2", "2"), "/rejected/1/seq"},
	} {
		for _, err := range []error{directions[1].decode(tc.data), protocol.Validate("RecordsAck", tc.data)} {
			assert.Equal(t, tc.at, protocolError(t, err).At)
		}
	}
}

func TestDecodeEncode_ApprovalKeepsEventIDAndCallKey(t *testing.T) {
	data := []byte(`{"type":"records","sessionId":"s1","records":[{"seq":1,"turnId":"t","at":"2026-01-01T00:00:00.000Z",` +
		`"eventId":"event_1","callKey":"call_1","kind":"approval_requested","body":{"approvalId":"a1",` +
		`"toolKind":"edit","title":"x\u0000y","options":[],"detail":{"truncated":true}}}]}`)
	for range 2 {
		m, out, err := directions[0].roundTrip(data)
		require.NoError(t, err)
		record := m.(*protocol.Records).Records[0]
		require.Equal(t, new("event_1"), record.EventID)
		require.Equal(t, new("call_1"), record.CallKey)
		assert.JSONEq(t, `{"approvalId":"a1","toolKind":"edit","title":"xy","options":[],"detail":{"truncated":true}}`, string(record.Body))
		data = out
	}
}

func TestDecode_RejectedApprovalReplayAndConflictAreSyntacticallyValid(t *testing.T) {
	frame := func(title string) []byte {
		return []byte(`{"type":"records","sessionId":"s1","records":[{"seq":1,"turnId":"t1","at":"2026-01-01T00:00:00.000Z",` +
			`"eventId":"event_1","callKey":"k1","kind":"approval_requested","body":{"approvalId":"a1",` +
			`"toolKind":"edit","title":"` + title + `","options":[],"detail":{"paths":[]}}}]}`)
	}
	first, err := protocol.DecodeEdgeToCenter(frame(""))
	require.NoError(t, err)
	ack, err := protocol.DecodeCenterToEdge(readFile(t, "examples/RecordsAck/partial.json"))
	require.NoError(t, err)
	require.Equal(t, "s1", ack.(*protocol.RecordsAck).SessionID)
	require.Equal(t, 1, ack.(*protocol.RecordsAck).Rejected[0].Seq)
	require.Equal(t, "approval_unavailable", string(ack.(*protocol.RecordsAck).Rejected[0].Reason))
	retry, err := protocol.DecodeEdgeToCenter(frame(""))
	require.NoError(t, err)
	assert.Equal(t, first, retry)
	_, out, err := directions[0].roundTrip(frame("changed"))
	require.NoError(t, err)
	assert.JSONEq(t, string(frame("changed")), string(out))
}

func TestDecode_RecordSequenceSyntax(t *testing.T) {
	for _, seq := range []string{"1.0", "1e3", "1E+0", "1.0000000000000001", "9007199254740992"} {
		t.Run(seq, func(t *testing.T) {
			record := `{"\u0073eq": ` + seq + `,"turnId":"t1","at":"2026-01-01T00:00:00.000Z",` +
				`"kind":"approval_requested","body":{"approvalId":"a1","toolKind":"edit","title":"","options":[],"detail":{}}}`
			frame := []byte(`{"type":"records","sessionId":"s1","records":[` + record + `]}`)
			for _, err := range []error{directions[0].decode(frame), protocol.Validate("EdgeToCenter", frame)} {
				found := protocolError(t, err)
				assert.Equal(t, "invalid_message", found.Reason)
				assert.Equal(t, "/records/0/seq", found.At)
				assert.NotContains(t, found.Error(), seq)
			}
			for _, name := range []string{"ApprovalRequestedRecord", "DurableRecord"} {
				assert.Equal(t, "/seq", protocolError(t, protocol.Validate(name, []byte(record))).At)
			}
		})
	}
}

func TestDecode_ToolBodyIntegerSyntax(t *testing.T) {
	for _, tc := range []struct{ field, number, at, definition string }{
		{"fileCount", "1.0", "/summary/fileCount", "ToolSummary"},
		{"format", "1e0", "/ref/format", "ToolRef"},
		{"bindingVersion", "1E+0", "/ref/bindingVersion", "ToolRef"},
	} {
		t.Run(tc.field, func(t *testing.T) {
			body := `{"callKey":"k1","summary":{"action":"read_file","status":"running","runtime":"unknown","history":"unknown","fileCount":1},` +
				`"ref":{"driver":"codex","format":1,"bindingVersion":1,"scopeId":"s","state":"pending"}}`
			body = strings.Replace(body, `"`+tc.field+`":1`, `"`+tc.field+`":`+tc.number+` `, 1)
			for _, kind := range []string{"tool_call", "tool_update"} {
				record := `{"seq":1,"turnId":"t1","at":"2026-01-01T00:00:00.000Z","eventId":"event_1","kind":"` + kind + `","body":` + body + `}`
				raw := `{"type":"records","sessionId":"s1","records":[` + record + `]}`
				assert.Equal(t, "/records/0/body"+tc.at, protocolError(t, decodeEdge(raw)).At)
				assert.Equal(t, "/body"+tc.at, protocolError(t, protocol.Validate("DurableRecord", []byte(record))).At)
			}
			assert.Equal(t, tc.at, protocolError(t, protocol.Validate("ToolCallBody", []byte(body))).At)
			var fields map[string]json.RawMessage
			require.NoError(t, json.Unmarshal([]byte(body), &fields))
			value := fields[strings.Split(tc.at, "/")[1]]
			assert.Equal(t, "/"+tc.field, protocolError(t, protocol.Validate(tc.definition, value)).At)
		})
	}
}

func TestDecode_PromptLastSeqSyntax(t *testing.T) {
	for _, seq := range []string{"-0", "1.0", "1e3", "9007199254740992", "0", "9007199254740991"} {
		t.Run(seq, func(t *testing.T) {
			params := []byte(`{"sessionId":"s1","turnId":"t1","text":"x","agent":"codex","cwd":".","nativeSessionId":null,"options":{},"lastSeq":` + seq + `}`)
			frame := []byte(`{"type":"command","kind":"prompt","commandId":"c1","params":` + string(params) + `}`)
			if seq == "0" || seq == "9007199254740991" {
				require.NoError(t, directions[1].decode(frame))
				return
			}
			for _, err := range []error{directions[1].decode(frame), protocol.Validate("Command", frame),
				protocol.Validate("CenterToEdge", frame), protocol.Validate("PromptCommand", frame)} {
				assert.Equal(t, "/params/lastSeq", protocolError(t, err).At)
			}
			assert.Equal(t, "/lastSeq", protocolError(t, protocol.Validate("PromptParams", params)).At)
		})
	}
}

func TestView2_UnionFieldsSurvive(t *testing.T) {
	bodies := map[string]any{
		"user_message":  protocol.UserMessageBody{},
		"agent_message": protocol.AgentMessageBody{},
		"notice":        protocol.NoticeBody{},
		"turn_end":      protocol.TurnEndBody{},
		"approval":      protocol.ApprovalBody{},
		"segment":       protocol.SegmentSummary{},
		"turn":          protocol.TurnOutcome{},
		"tool_call":     protocol.ToolOverview{},
	}
	for union, carrier := range map[string]any{
		"HistoryRecord":  protocol.HistoryRecord{},
		"SegmentMember":  protocol.SegmentMember{},
		"TimelineChange": protocol.TimelineChange{},
	} {
		for _, member := range leaves(t, union) {
			for _, s := range samplesOf(t, member) {
				require.NoError(t, protocol.Validate(union, s.data), s.name)
				assertKeeps(t, carrier, s.data, s.name)
				var item protocol.TimelineChange
				require.NoError(t, json.Unmarshal(s.data, &item), s.name)
				require.Contains(t, bodies, item.Kind, s.name)
				assertKeeps(t, bodies[item.Kind], item.Body, s.name)
			}
		}
	}
}

func TestView2_UsesExactDecimalStrings(t *testing.T) {
	data := readFile(t, "examples/HistoryPage/bigint.json")
	page, err := protocol.Decode[protocol.HistoryPage]("HistoryPage", data)
	require.NoError(t, err)
	require.Len(t, page.Records, 1)
	assert.Equal(t, protocol.PositiveLong("9007199254740993"), page.Records[0].RecordID)
	assert.Equal(t, protocol.Revision("9223372036854775807"), page.Revision)
	for _, name := range []string{"Revision", "PositiveLong"} {
		for _, bad := range []string{`1`, `"01"`, `"-1"`, `"+1"`, `"1e1"`, `"1.0"`, `"1\u0000"`, `"1\n"`, `"9223372036854775808"`} {
			assert.Error(t, protocol.Validate(name, []byte(bad)), name)
		}
	}
	assert.NoError(t, protocol.Validate("Revision", []byte(`"0"`)))
	assert.Error(t, protocol.Validate("PositiveLong", []byte(`"0"`)))
}

func TestView2_SegmentSummaryByteLimit(t *testing.T) {
	data := string(readFile(t, "examples/SegmentPage/old-epoch.json"))
	withPath := func(path string) []byte {
		return []byte(strings.Replace(data, `"summary": {`, `"summary": {"path":"`+path+`",`, 1))
	}
	path := strings.Repeat("中", 170) + "ab"
	require.NoError(t, protocol.Validate("SegmentPage", withPath(path)))
	err := protocol.Validate("SegmentPage", withPath(path+"x"))
	assert.Equal(t, "/records/0/body/summary/path", protocolError(t, err).At)
}
