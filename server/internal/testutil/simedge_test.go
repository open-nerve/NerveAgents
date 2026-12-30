package testutil

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// scripted is a server for a SimEdge that does only what the test tells it to do.
type scripted struct {
	t        *testing.T
	url      string
	conns    chan *scriptedConn
	conn     *scriptedConn           // the latest one
	kept     []protocol.EdgeToCenter // that until has passed over
	commands int
}

type scriptedConn struct {
	*websocket.Conn
	received chan protocol.EdgeToCenter // closed when the connection has ended
}

func newScripted(t *testing.T) *scripted {
	s := &scripted{t: t, conns: make(chan *scriptedConn, 100)}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.CloseNow() }()
		conn.SetReadLimit(-1)
		c := &scriptedConn{conn, make(chan protocol.EdgeToCenter, 1000)}
		defer close(c.received)
		s.conns <- c
		for {
			_, data, err := conn.Read(t.Context())
			if err != nil {
				return
			}
			m, err := protocol.DecodeEdgeToCenter(data)
			if !assert.NoError(t, err) {
				return
			}
			c.received <- m
		}
	}))
	t.Cleanup(server.Close)
	s.url = server.URL
	return s
}

// edge starts an edge program for the server, whose agent does these steps for every
// prompt.
func (s *scripted) edge(steps ...SimStep) *SimEdge {
	return s.edgeWith(SimEdgeOptions{Plan: func(string) SimPlan { return SimPlan{Steps: steps} }})
}

func (s *scripted) edgeWith(o SimEdgeOptions) *SimEdge {
	o.MachineID, o.Credential, o.URL = "m1", "key", func() string { return s.url }
	return NewSimEdge(s.t, o)
}

// accept waits for the edge program to connect, and asks it about these commands.
func (s *scripted) accept(pending ...string) {
	s.t.Helper()
	s.conn, s.kept = Receive(s.t, "a connection", s.conns), nil
	hello := read[*protocol.Hello](s)
	assert.Equal(s.t, "m1", hello.MachineID)
	assert.Equal(s.t, "key", hello.Credential)
	s.send(&protocol.HelloOK{Type: protocol.HelloOKTypeHelloOK, ServerVersion: "test"})
	s.send(&protocol.CommandsPending{Type: protocol.CommandsPendingTypeCommandsPending, CommandIDs: append([]string{}, pending...)})
	read[*protocol.MachineStatus](s)
}

func (s *scripted) hangUp() { _ = s.conn.CloseNow() }

func (s *scripted) send(m protocol.CenterToEdge) {
	s.t.Helper()
	data, err := protocol.EncodeCenterToEdge(m)
	require.NoError(s.t, err)
	_ = s.conn.Write(s.t.Context(), websocket.MessageText, data) // the edge program may be dead
}

func (s *scripted) command(kind protocol.CommandKind, params any) (id string) {
	s.t.Helper()
	s.commands++
	id = fmt.Sprintf("c%03d", s.commands)
	s.commandAs(id, kind, params)
	return id
}

func (s *scripted) commandAs(id string, kind protocol.CommandKind, params any) {
	s.t.Helper()
	data, err := json.Marshal(params)
	require.NoError(s.t, err)
	s.send(&protocol.Command{Type: "command", CommandID: id, Kind: kind, Params: data})
}

func (s *scripted) prompt(sessionID, turnID string, change ...func(*protocol.PromptParams)) (id string) {
	s.t.Helper()
	params := protocol.PromptParams{SessionID: sessionID, TurnID: turnID, Text: "hello", Agent: protocol.AgentKindCodex, Cwd: "/"}
	for _, fn := range change {
		fn(&params)
	}
	return s.command(protocol.CommandKindPrompt, params)
}

func (s *scripted) receive() protocol.EdgeToCenter {
	s.t.Helper()
	m := Receive(s.t, "a message", s.conn.received)
	require.NotNil(s.t, m, "the connection has ended")
	return m
}

// read returns the next message, which has to be of this type.
func read[T protocol.EdgeToCenter](s *scripted) T {
	s.t.Helper()
	m := s.receive()
	found, ok := m.(T)
	require.True(s.t, ok, "%T: %+v", m, m)
	return found
}

// until returns the next message of this type, and keeps all others.
func until[T protocol.EdgeToCenter](s *scripted) T {
	s.t.Helper()
	for i := 0; ; i++ {
		if i == len(s.kept) {
			s.kept = append(s.kept, s.receive())
		}
		if m, ok := s.kept[i].(T); ok {
			s.kept = slices.Delete(s.kept, i, i+1)
			return m
		}
	}
}

// passed returns all messages of this type that until has kept.
func passed[T protocol.EdgeToCenter](s *scripted) (list []T) {
	s.kept = slices.DeleteFunc(s.kept, func(m protocol.EdgeToCenter) bool {
		found, ok := m.(T)
		if ok {
			list = append(list, found)
		}
		return ok
	})
	return list
}

// result returns the result of the command.
func (s *scripted) result(id string) *protocol.CommandResult {
	s.t.Helper()
	for {
		if r := until[*protocol.CommandResult](s); r.CommandID == id {
			return r
		}
	}
}

// ended returns when the edge program has cut the connection.
func (c *scriptedConn) ended(t *testing.T) {
	t.Helper()
	for Receive(t, "the end of the connection", c.received) != nil { //nolint:revive // skips
	}
}

// records returns the next n records of all sessions, and confirms nothing.
func (s *scripted) records(n int) (list []protocol.DurableRecord) {
	s.t.Helper()
	for len(list) < n {
		list = append(list, until[*protocol.Records](s).Records...)
	}
	require.Len(s.t, list, n)
	return list
}

func short(records []protocol.DurableRecord) (list []string) {
	for _, r := range records {
		list = append(list, fmt.Sprint(r.Seq, " ", r.Kind))
	}
	return list
}

func (s *scripted) confirm(sessionID string, seq int) {
	s.t.Helper()
	s.send(&protocol.RecordsAck{Type: protocol.RecordsAckTypeRecordsAck, SessionID: sessionID, AckedSeq: seq})
}

func (s *scripted) confirmResult(id string) {
	s.t.Helper()
	s.send(&protocol.CommandResultAck{Type: protocol.CommandResultAckTypeCommandResultAck, CommandID: id})
}

func decoded[T any](t *testing.T, data []byte) (v T) {
	t.Helper()
	require.NoError(t, json.Unmarshal(data, &v))
	return v
}

func resultCode(r *protocol.CommandResult) string {
	if r.OK {
		return "ok"
	}
	return string(r.Error.Code)
}

func waitForState(t *testing.T, e *SimEdge, is func(SimState) bool) {
	t.Helper()
	require.Eventually(t, func() bool { return is(e.State()) }, 20*time.Second, time.Millisecond)
}

func TestSimEdge_CarriesOutACommandOnce_AndRepeatsTheResultUntilItIsConfirmed(t *testing.T) {
	s := newScripted(t)
	e := s.edge()
	s.accept()
	assert.Empty(t, read[*protocol.CommandsState](s).Seen)
	id := s.command(protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: "/here"})
	first := read[*protocol.CommandResult](s)
	assert.Equal(t, "/here", decoded[protocol.CheckDirResult](t, *first.Result).ResolvedPath)
	s.commandAs(id, protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: "/there"})
	assert.Equal(t, first, read[*protocol.CommandResult](s), "the same result")

	// After a restart too: when it is asked about it, and when it is not.
	e.Kill()
	s.accept(id, "never seen")
	state := read[*protocol.CommandsState](s)
	assert.Equal(t, []string{"never seen"}, state.Unseen)
	require.Len(t, state.Seen, 1)
	assert.Equal(t, protocol.SeenCommand{CommandID: id, OK: true, Result: first.Result}, state.Seen[0])
	s.hangUp()
	s.accept()
	assert.Empty(t, read[*protocol.CommandsState](s).Seen)
	assert.Equal(t, first, read[*protocol.CommandResult](s))
	assert.Len(t, e.Journal().Done, 1)

	s.confirmResult(id)
	waitForState(t, e, SimState.AtRest)
	s.hangUp()
	s.accept(id)
	assert.Equal(t, []string{id}, read[*protocol.CommandsState](s).Unseen, "it has forgotten it, as it may")
}

func TestSimEdge_KeepsRecordsUntilTheyAreConfirmed(t *testing.T) {
	s := newScripted(t)
	e := s.edge(SimSays, SimNotices)
	s.accept()
	s.prompt("s1", "t1", func(p *protocol.PromptParams) { p.LastSeq = 7 })
	written := s.records(3)
	assert.Equal(t, []string{"8 agent_message", "9 notice", "10 turn_end"}, short(written), "after what the server has")
	assert.Equal(t, protocol.TurnEndReasonCompleted, decoded[protocol.TurnEndBody](t, written[2].Body).Reason)
	assert.Equal(t, written, e.Journal().Records["s1"])
	s.confirm("s1", 8)
	waitForState(t, e, func(state SimState) bool { return state.Unconfirmed["s1"] == 2 })

	s.hangUp()
	s.accept()
	assert.Equal(t, written[1:], read[*protocol.Records](s).Records, "the same with the same numbers")
	e.Kill()
	s.accept()
	assert.Equal(t, written[1:], read[*protocol.Records](s).Records, "the spool has survived")
	s.confirm("s1", 10)
	waitForState(t, e, func(state SimState) bool { return len(state.Unconfirmed) == 0 })

	// It remembers the last number, although the server and the spool have forgotten it.
	e.Kill()
	s.accept()
	s.prompt("s1", "t2", func(p *protocol.PromptParams) { p.LastSeq = 3 })
	assert.Equal(t, 11, s.records(3)[0].Seq)
}

func TestSimEdge_KilledDuringATurn_EndsItBeforeItTakesNewCommands(t *testing.T) {
	s := newScripted(t)
	e := s.edge(SimSays, SimAsksBoth)
	s.accept()
	id := s.prompt("s1", "t1")
	asked := s.records(3)
	s.confirm("s1", 3)
	waitForState(t, e, func(state SimState) bool { return len(state.Approvals) == 2 && len(state.Unconfirmed) == 0 })
	e.Kill()
	s.accept(id)
	left := s.records(3)
	assert.Equal(t, []string{"4 approval_resolved", "5 approval_resolved", "6 turn_end"}, short(left))
	for i, r := range left[:2] {
		resolved := decoded[protocol.ApprovalResolvedBody](t, r.Body)
		assert.Equal(t, protocol.ApprovalResolvedBodyOutcomeExpired, resolved.Outcome)
		assert.Equal(t, decoded[protocol.ApprovalRequestedBody](t, asked[i+1].Body).ApprovalID, resolved.ApprovalID)
	}
	end := decoded[protocol.TurnEndBody](t, left[2].Body)
	assert.Equal(t, protocol.TurnEndReasonInterrupted, end.Reason)
	assert.Nil(t, end.DurationMs)
	seen := until[*protocol.CommandsState](s).Seen
	require.Len(t, seen, 1)
	assert.True(t, seen[0].OK, "the turn had begun")
	assert.Empty(t, e.State().Turns)
}

func TestSimEdge_ACommandThatWasRunningWhenItWasKilled_IsUnknown(t *testing.T) {
	s := newScripted(t)
	e := s.edge()
	e.KillAfter(1) // it has noted that it carries it out
	s.accept()
	id := s.command(protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: "/"})
	s.conn.ended(t)
	s.accept(id)
	seen := read[*protocol.CommandsState](s).Seen
	require.Len(t, seen, 1)
	assert.Equal(t, protocol.ErrorCodeCommandResultUnknown, seen[0].Error.Code)
	assert.Empty(t, e.Journal().Done)
}

func TestSimEdge_ACommandThatTakesTime_GoesOnWithoutAConnection_ButNotWithoutTheProgram(t *testing.T) {
	s := newScripted(t)
	begun, goOn := make(chan string, 1), make(chan struct{})
	e := s.edgeWith(SimEdgeOptions{Work: func(ctx context.Context, c *protocol.Command) {
		begun <- c.CommandID
		select {
		case <-goOn:
		case <-ctx.Done():
		}
	}})
	s.accept()
	read[*protocol.CommandsState](s)
	id := s.command(protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: "/"})
	assert.Equal(t, id, Receive(t, "the command", begun))
	s.hangUp()

	s.accept(id)
	assert.Equal(t, []string{id}, read[*protocol.CommandsState](s).Running)
	s.commandAs(id, protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: "/"})
	require.Eventually(t, func() bool { return slices.Equal([]string{id}, e.Journal().Again) }, 20*time.Second, time.Millisecond)
	goOn <- struct{}{}
	assert.True(t, s.result(id).OK)
	s.confirmResult(id)
	assert.Equal(t, []string{id}, e.Journal().Running)
	assert.Len(t, e.Journal().Done, 1)

	id = s.command(protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: "/"})
	assert.Equal(t, id, Receive(t, "the command", begun))
	e.Kill()
	s.accept(id)
	seen := read[*protocol.CommandsState](s).Seen
	require.Len(t, seen, 1)
	assert.Equal(t, protocol.ErrorCodeCommandResultUnknown, seen[0].Error.Code)
}

func TestSimEdge_Answers_AndCancels(t *testing.T) {
	s := newScripted(t)
	e := s.edge(SimAsks, SimAsks, SimSays)
	s.accept()
	s.prompt("s1", "t1")
	ask := func(r protocol.DurableRecord) string {
		return decoded[protocol.ApprovalRequestedBody](t, r.Body).ApprovalID
	}
	answer := func(id string) string {
		c := s.command(protocol.CommandKindAnswerApproval, protocol.AnswerApprovalParams{SessionID: "s1", ApprovalID: id, OptionID: "no"})
		return resultCode(s.result(c))
	}
	first := ask(s.records(1)[0])
	assert.Equal(t, "ok", answer(first))
	assert.Equal(t, "approval_not_pending", answer(first), "again")
	assert.Equal(t, "approval_not_pending", answer("another"))
	waitForState(t, e, func(state SimState) bool { return len(state.Approvals) == 1 && state.Approvals[0] != first })

	cancel := func(turnID string) string {
		return resultCode(s.result(s.command(protocol.CommandKindCancel, protocol.CancelParams{SessionID: "s1", TurnID: turnID})))
	}
	assert.Equal(t, "no_turn_in_progress", cancel("another"))
	assert.Equal(t, "ok", cancel("t1"))
	waitForState(t, e, func(state SimState) bool { return len(state.Turns) == 0 })
	assert.Equal(t, "no_turn_in_progress", cancel("t1"))

	written := e.Journal().Records["s1"]
	assert.Equal(t, []string{"1 approval_requested", "2 approval_resolved", "3 approval_requested", "4 approval_resolved", "5 turn_end"}, short(written))
	answered := decoded[protocol.ApprovalResolvedBody](t, written[1].Body)
	assert.Equal(t, protocol.ApprovalResolvedBodyOutcomeAnswered, answered.Outcome)
	assert.Equal(t, "no", *answered.OptionID)
	assert.Equal(t, protocol.ApprovalResolvedBodyOutcomeExpired, decoded[protocol.ApprovalResolvedBody](t, written[3].Body).Outcome)
	assert.Equal(t, protocol.TurnEndReasonCancelled, decoded[protocol.TurnEndBody](t, written[4].Body).Reason)
}

func TestSimEdge_ACancelOvertakesItsPrompt(t *testing.T) {
	s := newScripted(t)
	proceed := make(chan struct{})
	e := s.edgeWith(SimEdgeOptions{Plan: func(string) SimPlan { <-proceed; return SimPlan{} }})
	s.accept()
	prompt := s.prompt("s1", "t1")
	assert.Equal(t, "ok", resultCode(s.result(s.command(protocol.CommandKindCancel, protocol.CancelParams{SessionID: "s1", TurnID: "t1"}))))
	close(proceed)
	assert.Equal(t, "no_turn_in_progress", resultCode(s.result(prompt)))
	assert.Empty(t, e.Journal().Records)
	assert.Len(t, e.Journal().Done, 1, "the cancel, but no turn")

	// The agent was being started by then. It stays, so its options are reported again.
	assert.Len(t, passed[*protocol.SessionInfo](s), 1)
	for range 2 {
		s.hangUp()
		s.accept()
		assert.Equal(t, "s1", until[*protocol.SessionInfo](s).SessionID)
	}
}

func TestSimEdge_OneTurnAtATime(t *testing.T) {
	s := newScripted(t)
	s.edge(SimAsks)
	s.accept()
	first := s.result(s.prompt("s1", "t1"))
	assert.Equal(t, "turn_in_progress", resultCode(s.result(s.prompt("s1", "t2"))))
	assert.Equal(t, "ok", resultCode(s.result(s.prompt("s2", "t3"))), "another session")

	s.command(protocol.CommandKindCancel, protocol.CancelParams{SessionID: "s1", TurnID: "t1"})
	for r := s.records(1)[0]; r.TurnID != "t1" || r.Kind != "turn_end"; r = s.records(1)[0] { //nolint:revive // skips
	}
	native := decoded[protocol.PromptResult](t, *first.Result).NativeSessionID
	again := s.result(s.prompt("s1", "t4", func(p *protocol.PromptParams) { p.NativeSessionID = &native }))
	assert.Equal(t, native, decoded[protocol.PromptResult](t, *again.Result).NativeSessionID)
}

func TestSimEdge_ForgetsADeletedSession(t *testing.T) {
	for name, remove := range map[string]func(s *scripted){
		"the server says so": func(s *scripted) {
			s.send(&protocol.SessionGone{Type: protocol.SessionGoneTypeSessionGone, SessionID: "s1"})
		},
		"the server wants it to stop": func(s *scripted) {
			s.command(protocol.CommandKindCloseSession, protocol.CloseSessionParams{SessionID: "s1"})
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newScripted(t)
			e := s.edge(SimSays, SimAsks)
			s.accept()
			s.prompt("s1", "t1")
			s.records(2)
			remove(s)
			waitForState(t, e, func(state SimState) bool { return len(state.Turns)+len(state.Unconfirmed) == 0 })
			NothingRunning(t, "internal/testutil.(*simTurn)")
			assert.Len(t, e.Journal().Records["s1"], 2, "it writes nothing any more")
			e.Kill()
			s.accept()
			read[*protocol.CommandsState](s) // it has nothing to say about it
		})
	}
}

func TestSimEdge_Live_OnlyForThoseWhoWatch(t *testing.T) {
	s := newScripted(t)
	e := s.edge(SimSays, SimCounts, SimAsks, SimSays, SimWorks)
	watch := func(on bool) {
		s.send(&protocol.Watch{Type: protocol.WatchTypeWatch, SessionID: "s1", On: on})
	}
	s.accept()
	s.prompt("s1", "t1")
	asked := decoded[protocol.ApprovalRequestedBody](t, s.records(2)[1].Body) // no live content before that, see until
	assert.Empty(t, passed[*protocol.Live](s), "nobody watches")
	watch(true)
	assert.Contains(t, string(until[*protocol.Live](s).Event), `"usage"`, "what it knows, for the new one")

	s.command(protocol.CommandKindAnswerApproval, protocol.AnswerApprovalParams{SessionID: "s1", ApprovalID: asked.ApprovalID, OptionID: "yes"})
	written := s.records(3) // the answer, a message and the end
	text := []rune{}
	var kinds []string
	for _, live := range passed[*protocol.Live](s) {
		kinds = append(kinds, decoded[struct{ Kind string }](t, live.Event).Kind)
		if delta := decoded[protocol.MessageDeltaEvent](t, live.Event); delta.Kind == protocol.MessageDeltaEventKindMessageDelta {
			assert.Equal(t, *written[1].NativeID, delta.MessageID)
			assert.Equal(t, len(utf16.Encode(text)), delta.Offset, "in the units of JavaScript")
			text = append(text, []rune(delta.Text)...)
		}
	}
	assert.Equal(t, []string{"message_delta", "message_delta", "message_delta"}, kinds)
	assert.Equal(t, decoded[protocol.AgentMessageBody](t, written[1].Body).Text, string(text))
	waitForState(t, e, func(state SimState) bool { return len(state.Turns) == 0 })

	watch(false)
	s.prompt("s1", "t2")
	s.records(2)
	assert.Empty(t, passed[*protocol.Live](s), "nobody watches any more")
}

func TestSimEdge_TrackedToolsAreDurableAndRetainCallIdentity(t *testing.T) {
	s := newScripted(t)
	s.edge(SimWorks)
	s.accept()
	s.prompt("s1", "t1", func(p *protocol.PromptParams) { p.TrackTools = new(true) })
	written := s.records(4)
	require.Equal(t, []string{"1 tool_tracking", "2 tool_call", "3 tool_update", "4 turn_end"}, short(written))
	keys := make(map[string]bool)
	for _, r := range written {
		require.NotNil(t, r.EventID)
		require.False(t, keys[*r.EventID])
		keys[*r.EventID] = true
	}
	start := decoded[protocol.ToolCallBody](t, written[1].Body)
	end := decoded[protocol.ToolCallBody](t, written[2].Body)
	require.NotEmpty(t, start.CallKey)
	assert.Equal(t, start.CallKey, end.CallKey)
}

func TestSimEdge_Options(t *testing.T) {
	s := newScripted(t)
	e := s.edge()
	s.accept()
	set := func(option protocol.OptionID, value string, options protocol.ChosenOptions) *protocol.CommandResult {
		return s.result(s.command(protocol.CommandKindSetOption, protocol.SetOptionParams{
			SessionID: "s1", Agent: protocol.AgentKindCodex, Cwd: "/", NativeSessionID: "n", Option: option, Value: value, Options: options,
		}))
	}
	of := func(r *protocol.CommandResult) protocol.SessionOptions {
		require.True(t, r.OK)
		return decoded[protocol.SetOptionResult](t, *r.Result).Options
	}
	high, gone := "high", "gone"
	options := of(set(protocol.OptionIDModel, "deep", protocol.ChosenOptions{Effort: &high, Mode: &gone}))
	assert.Equal(t, "deep", options.Model.Current)
	assert.Equal(t, "high", options.Effort.Current, "what was chosen before")
	assert.Equal(t, "ask", options.Mode.Current, "what the agent does not know is skipped")
	assert.Nil(t, of(set(protocol.OptionIDModel, "plain", protocol.ChosenOptions{})).Effort)
	assert.Equal(t, "plain", e.Journal().Options["s1"].Model.Current)

	refused := set(protocol.OptionIDEffort, "low", protocol.ChosenOptions{})
	assert.Equal(t, protocol.ErrorCodeOptionInvalid, refused.Error.Code)
	assert.Equal(t, protocol.OptionIDEffort, *refused.Error.Option)
	infos := passed[*protocol.SessionInfo](s)
	require.Len(t, infos, 1, "before that, what there is")
	assert.Nil(t, infos[0].Options.Effort)

	id := s.prompt("s2", "t1", func(p *protocol.PromptParams) { p.Options.Mode = &gone })
	assert.Equal(t, "option_invalid", resultCode(s.result(id)))
	infos = passed[*protocol.SessionInfo](s)
	require.Len(t, infos, 1)
	assert.Equal(t, "ask", infos[0].Options.Mode.Current)

	// The latest options come after the results, which can be older.
	s.hangUp()
	s.accept()
	for range 4 {
		until[*protocol.CommandResult](s)
	}
	assert.Empty(t, passed[*protocol.SessionInfo](s))
	assert.Equal(t, "s1", read[*protocol.SessionInfo](s).SessionID)
	assert.False(t, e.Journal().Options["s1"].Uncertain)
	assert.True(t, e.Journal().Options["s2"].Uncertain, "the agent does not have this session, so nobody repeats it")
	s.prompt("s3", "t2")
	assert.Equal(t, "s3", until[*protocol.SessionInfo](s).SessionID, "and s2 has not come before")
	assert.False(t, e.Journal().Options["s3"].Uncertain)
	e.Kill()
	assert.True(t, e.Journal().Options["s3"].Uncertain, "nobody repeats it now")
}

func TestSimEdge_OptionsOfASessionThatTheAgentDoesNotHave_AreReportedOnce(t *testing.T) {
	s := newScripted(t)
	working, goOn := make(chan struct{}), make(chan struct{})
	e := s.edgeWith(SimEdgeOptions{Work: func(context.Context, *protocol.Command) {
		working <- struct{}{}
		<-goOn
	}})
	s.accept()
	gone := "gone"
	id := s.prompt("s1", "t1", func(p *protocol.PromptParams) { p.Options.Mode = &gone })
	Receive(t, "the command", working)
	s.hangUp()
	waitForState(t, e, func(is SimState) bool { return !is.Connected })
	goOn <- struct{}{}
	waitForState(t, e, func(is SimState) bool { return is.Results == 1 })
	for i := range 2 {
		s.accept()
		assert.Equal(t, "option_invalid", resultCode(s.result(id)))
		if i == 0 {
			assert.Equal(t, "ask", until[*protocol.SessionInfo](s).Options.Mode.Current)
		}
		s.hangUp()
	}
	s.accept()
	s.result(id)
	s.command(protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: "/"})
	Receive(t, "the next command", working)
	goOn <- struct{}{}
	until[*protocol.CommandResult](s)
	assert.Empty(t, passed[*protocol.SessionInfo](s))
}

func TestSimEdge_TheAgentAnswersTooLate_TheOptionMayChangeAllTheSame(t *testing.T) {
	s := newScripted(t)
	answers := []SimAnswer{LateAndRefused, LateAndChanged, InTime}
	e := s.edgeWith(SimEdgeOptions{Answers: func(*protocol.Command) (next SimAnswer) {
		next, answers = answers[0], answers[1:]
		return next
	}})
	s.accept()
	set := func(value string) (id string) {
		return s.command(protocol.CommandKindSetOption, protocol.SetOptionParams{
			SessionID: "s1", Agent: protocol.AgentKindCodex, Cwd: "/", NativeSessionID: "n", Option: protocol.OptionIDModel, Value: value,
		})
	}
	refused := set("deep")
	assert.Equal(t, "internal", resultCode(s.result(refused)))
	changed := set("deep")
	assert.Equal(t, "internal", resultCode(s.result(changed)))
	assert.Equal(t, "deep", until[*protocol.SessionInfo](s).Options.Model.Current)
	last := set("plain")
	assert.True(t, s.result(last).OK)
	assert.Empty(t, passed[*protocol.SessionInfo](s))

	for _, id := range []string{refused, changed, last} {
		s.confirmResult(id)
	}
	waitForState(t, e, SimState.AtRest)
	var done []string
	for _, d := range e.Journal().Done {
		done = append(done, d.CommandID)
	}
	assert.Equal(t, []string{changed, last}, done)
}

func TestSimEdge_MessagesThatDoNotArrive_OrTwice(t *testing.T) {
	s := newScripted(t)
	fate := map[string]SimDelivery{"s1": Lost, "c001": Repeated}
	ends := make(chan SimInterrupted, 10)
	e := s.edgeWith(SimEdgeOptions{
		Plan: func(string) SimPlan { return SimPlan{Steps: []SimStep{SimAsks}} },
		Receive: func(m protocol.CenterToEdge) SimDelivery {
			switch m := m.(type) {
			case *protocol.Command:
				return fate[m.CommandID]
			case *protocol.RecordsAck:
				return fate[m.SessionID]
			}
			return Delivered
		},
		Interrupted: func(i SimInterrupted) { ends <- i },
	})
	s.accept()
	assert.Equal(t, "ok", resultCode(s.result(s.prompt("s1", "t1"))))
	assert.Len(t, e.Journal().Done, 1)
	s.records(1)
	s.confirm("s1", 1)
	s.conn.ended(t)
	assert.Equal(t, SimInterrupted{Records: 1, Results: 1, Turns: 1, Approvals: 1}, Receive(t, "the end", ends))
	assert.Equal(t, 1, e.State().Unconfirmed["s1"])
	s.accept()
	e.Kill()
	assert.True(t, Receive(t, "the end", ends).Killed)
}

func TestSimEdge_NoServer_ItTriesAgain_AndStops(t *testing.T) {
	s := newScripted(t)
	asked := make(chan struct{}, 1000)
	e := NewSimEdge(t, SimEdgeOptions{MachineID: "m1", Credential: "key", URL: func() string {
		select {
		case asked <- struct{}{}:
		default:
		}
		if len(asked) < 3 {
			return ""
		}
		return s.url
	}})
	s.accept()
	e.Stop()
	s.conn.ended(t)
	NothingRunning(t, "internal/testutil.(*simProgram)")
	e.Kill() // too late for anything
}

// Whatever it was writing when it was killed: the server gets a whole story.
func TestSimEdge_KilledAfterAnyWrite_LeavesNothingUndone(t *testing.T) {
	for n := 1; ; n++ {
		s := newScripted(t)
		e := s.edge(SimSays, SimAsks, SimNotices)
		e.KillAfter(n)
		s.accept()
		id := s.prompt("s1", "t1")
		killed := s.follow(e, id)

		journal := e.Journal()
		requested, resolved, ends := 0, 0, 0
		for i, r := range journal.Records["s1"] {
			assert.Equal(t, i+1, r.Seq, "after %d writes", n)
			switch r.Kind {
			case "approval_requested":
				requested++
			case "approval_resolved":
				resolved++
			case "turn_end":
				ends++
			}
		}
		assert.GreaterOrEqual(t, resolved, requested, "after %d writes", n)
		if len(journal.Records) > 0 { // or it was killed before the turn began
			assert.GreaterOrEqual(t, ends, 1, "after %d writes", n)
		}
		assert.LessOrEqual(t, ends, 2, "after %d writes", n)
		done := map[string]int{}
		for _, d := range journal.Done {
			done[d.CommandID]++
			assert.Equal(t, 1, done[d.CommandID], "after %d writes: %s", n, d.Kind)
		}
		assert.Empty(t, e.State().Turns)
		e.Stop()
		if !killed {
			require.Greater(t, n, 10, "it was killed in the middle")
			return
		}
	}
}

// follow does what a server does until the edge program has nothing left to say, and
// reports whether it was killed meanwhile.
func (s *scripted) follow(e *SimEdge, open string) (killed bool) {
	s.t.Helper()
	limit := time.After(20 * time.Second)
	for settled := false; !settled || !e.State().AtRest() || len(e.State().Turns) > 0; {
		var m protocol.EdgeToCenter
		ended := false
		select {
		case m = <-s.conn.received:
			ended = m == nil
		case <-time.After(time.Millisecond): // look again
		case <-limit:
			s.t.Fatal("it does not come to rest")
		}
		if ended {
			killed = true
			s.accept(open)
			continue
		}
		switch m := m.(type) {
		case *protocol.Records:
			for _, r := range m.Records {
				if r.Kind == "approval_requested" {
					id := decoded[protocol.ApprovalRequestedBody](s.t, r.Body).ApprovalID
					s.command(protocol.CommandKindAnswerApproval, protocol.AnswerApprovalParams{SessionID: "s1", ApprovalID: id, OptionID: "yes"})
				}
			}
			s.confirm(m.SessionID, m.Records[len(m.Records)-1].Seq)
		case *protocol.CommandResult:
			settled = settled || m.CommandID == open
			s.confirmResult(m.CommandID)
		case *protocol.CommandsState:
			for _, c := range m.Seen {
				settled = settled || c.CommandID == open
				s.confirmResult(c.CommandID)
			}
			settled = settled || slices.Contains(m.Unseen, open)
		}
	}
	return killed
}

func TestPlanTurn_DependsOnTheSeedAndTheText_AndLeavesNothingOut(t *testing.T) {
	found := map[string]bool{}
	for i := range 1000 {
		text := fmt.Sprint("p", i)
		plan := PlanTurn(1, text)
		require.Equal(t, plan, PlanTurn(1, text))
		for _, step := range plan.Steps {
			found[string(step)] = true
		}
		found["refuses "+string(plan.Refuse)] = true
		found["ends "+string(plan.End)] = true
		found[fmt.Sprint("stubborn ", plan.Stubborn)] = true
	}
	assert.Len(t, found, 6+2+3+2, "%v", found)
	assert.NotEqual(t, PlanTurn(1, "p1"), PlanTurn(2, "p1"))
}
