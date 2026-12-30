//go:build integration

package app

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
	"github.com/open-nerve/nerveagents/server/internal/webws"
)

func ptr[T any](v T) *T { return &v }

func TestCenter_AWholeConversation(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	everything := b.Connect()
	assert.Empty(t, m.connect())
	assert.Equal(t, []string{"machine online"}, next(t, everything, 1))
	m.settle(protocol.CommandsState{})
	m.Send(&protocol.MachineStatus{
		Type: protocol.MachineStatusTypeMachineStatus, OS: protocol.MachineOS{Platform: "linux", Arch: "x64", Hostname: "secret-host"},
		Agents: []protocol.AgentStatus{{Kind: "codex", Installed: true, SignedIn: ptr(true)}},
	})
	assert.True(t, testutil.Pushed[protocol.MachinePush](everything).Machine.Agents[0].Installed)

	session := m.addSession(b)
	assert.Equal(t, []string{"session idle"}, next(t, everything, 1))
	page := c.watch(b, session)
	assert.Equal(t, &protocol.Watch{Type: protocol.WatchTypeWatch, SessionID: session, On: true}, testutil.Expect[*protocol.Watch](m.EdgeClient))

	turn, prompted := m.prompt(b, session)
	assert.Equal(t, []string{"record user_message", "turn running", "session running"}, next(t, page, 3))
	delta := protocol.MessageDeltaEvent{Kind: protocol.MessageDeltaEventKindMessageDelta, MessageID: "n1", Text: "a secret"}
	live := &protocol.Live{Type: protocol.LiveTypeLive, SessionID: session, TurnID: turn, Event: encode(t, delta)}
	assert.Equal(t, turn, m.stream(page, live).TurnID)

	m.done(prompted, protocol.PromptResult{NativeSessionID: "native"})
	m.reported(session, tracking(t, turn), tracked(message(t, 2, turn)), tracked(record(t, 3, turn, "approval_requested", protocol.ApprovalRequestedBody{
		ApprovalID: "a1", ToolKind: "execute", Title: "a secret title", Detail: protocol.ApprovalDetail{Command: ptr("cat /secret/place")},
		Options: []protocol.ApprovalOption{{OptionID: "yes", Kind: "allow_once", Label: "Yes"}},
	})))
	assert.Equal(t, []string{"record agent_message", "record approval", "turn awaiting_approval", "session awaiting_approval"}, next(t, page, 4))

	require.Equal(t, http.StatusAccepted, b.Send("POST", "/sessions/"+session+"/approvals/a1/answer", `{"optionId":"yes"}`).Code)
	answered, params := command[protocol.AnswerApprovalParams](m, protocol.CommandKindAnswerApproval)
	assert.Equal(t, protocol.AnswerApprovalParams{SessionID: session, ApprovalID: "a1", OptionID: "yes"}, params)
	m.done(answered, struct{}{})
	resolution := record(t, 4, turn, "approval_resolved", protocol.ApprovalResolvedBody{ApprovalID: "a1", Outcome: "answered", OptionID: ptr("yes")})
	resolution.EventID = &answered
	m.reported(session, resolution)
	assert.Equal(t, []string{"approval answered", "turn running", "session running"}, next(t, page, 3))

	m.Send(&protocol.SessionInfo{Type: protocol.SessionInfoTypeSessionInfo, SessionID: session, Title: ptr("a secret title")})
	assert.Equal(t, "a secret title", *testutil.Pushed[protocol.SessionPush](page).Session.Title)
	m.reported(session, tracked(turnEnd(t, 5, turn)))
	assert.Equal(t, []string{"record turn_end", "turn completed", "session idle"}, next(t, page, 3))

	page.Unsubscribe(session)
	assert.False(t, testutil.Expect[*protocol.Watch](m.EdgeClient).On)
	var kinds []string
	for _, r := range testutil.Decode[protocol.RecordPage](t, b.Send("GET", "/sessions/"+session+"/records", "")).Records {
		kinds = append(kinds, r.Kind)
	}
	assert.Equal(t, []string{"user_message", "agent_message", "approval", "turn_end"}, kinds)
	assert.Empty(t, m.Unexpected())
}

// stream has the machine send this live content until the page gets it. Until the server
// has subscribed at Redis, which it does after the start, live content is lost.
func (m *machine) stream(page *testutil.WebClient, live *protocol.Live) protocol.LivePush {
	m.c.t.Helper()
	require.Eventually(m.c.t, func() bool {
		m.Send(live)
		for _, got := range page.Left() {
			if _, ok := got.(protocol.LivePush); ok {
				return true
			}
		}
		return false
	}, 20*time.Second, 20*time.Millisecond, "no live content")
	return testutil.Pushed[protocol.LivePush](page)
}

// Two others write to the session before the subscription has its turn. What the first one
// causes goes to all pages, and looks as if the subscription were in effect. What the
// second one stores is not pushed to this page. So a page that fetched the records now
// would never get it.
func TestCenter_ASessionPushComesBeforeTheSubscriptionIsInEffect_ThePageStillGetsEveryRecord(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	turn, prompted := m.prompt(b, session)
	m.done(prompted, protocol.PromptResult{NativeSessionID: "native"})
	fetch := func() []protocol.TimelineRecord {
		return testutil.Decode[protocol.RecordPage](t, b.Send("GET", "/sessions/"+session+"/records", "")).Records
	}
	page := b.Connect()
	known := map[int64]protocol.TimelineRecord{}
	take := func() any { // by the rule: it fetches when it gets the answer, and only then
		got := testutil.Pushed[any](page)
		switch m := got.(type) {
		case protocol.SubscribedPush:
			for _, r := range fetch() {
				known[r.ID] = r
			}
		case protocol.RecordPush:
			known[m.Record.ID] = m.Record
		}
		return got
	}

	first := c.Lock(`LOCK TABLE record`)
	m.report(session, tracking(t, turn), tracked(turnEnd(t, 2, turn))) // has the session, and waits for the table
	c.WaitForBlocked(1)
	second := c.Lock(`LOCK TABLE command`)
	answer := b.Sending("POST", "/sessions/"+session+"/prompt", `{"text":"a secret question"}`) // is the next one
	testutil.WaitRunning(t, "internal/idempotency.(*Service).carryOut", "internal/store.(*sessionLocks).lock")
	page.Subscribe(session) // is the third
	testutil.WaitRunning(t, "internal/webws.(*conn).subscribe", "internal/store.(*sessionLocks).lock")

	first()
	for early := false; !early; {
		_, early = take().(protocol.SessionPush)
	}
	second()
	testutil.Decode[protocol.PromptResponse](t, testutil.Receive(t, "the answer to the prompt", answer))
	page.Subscribe("none") // is answered last
	for last := false; !last; {
		_, last = take().(protocol.SessionRemovedPush)
	}
	stored := map[int64]protocol.TimelineRecord{}
	for _, r := range fetch() {
		stored[r.ID] = r
	}
	assert.Len(t, stored, 3)
	assert.Equal(t, stored, known)
}

// Nobody would show it, and the user of another machine must not see it.
func TestCenter_LiveContentThatNobodyWatches_IsNotPassedOn(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m, other := c.addMachine(b), c.addMachine(b)
	m.connect()
	other.connect()
	session := m.addSession(b)
	page := c.watch(b, session)
	turn, _ := m.prompt(b, session)
	next(t, page, 3)
	live := func(messageID string) *protocol.Live {
		return &protocol.Live{Type: protocol.LiveTypeLive, SessionID: session, TurnID: turn, Event: encode(t,
			protocol.MessageDeltaEvent{Kind: protocol.MessageDeltaEventKindMessageDelta, MessageID: messageID, Text: "secret"})}
	}
	m.stream(page, live("own"))
	other.Send(live("foreign"))
	other.report(session, message(t, 1, turn))
	assert.Equal(t, session, testutil.Expect[*protocol.SessionGone](other.EdgeClient).SessionID, "so the live content has been handled")
	m.Send(live("last"))
	for last := false; !last; {
		event := string(testutil.Pushed[protocol.LivePush](page).Event)
		assert.NotContains(t, event, "foreign")
		last = strings.Contains(event, "last")
	}
}

// status returns how the server thinks that a command stands.
func (c *center) status(commandID string) string {
	c.t.Helper()
	return c.Text(`SELECT status FROM command WHERE id = $1`, commandID)
}

func TestCenter_TheMachineConnectsAgain_EverythingIsSettled(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	page := c.watch(b, session)
	testutil.Expect[*protocol.Watch](m.EdgeClient)
	turn, prompted := m.prompt(b, session)
	next(t, page, 3)

	m.disconnect()
	assert.Equal(t, []string{"machine offline"}, next(t, page, 1))
	c.WaitFor(`SELECT status = 'unknown' FROM command WHERE id = $1`, prompted)
	testutil.RequireError(t, b.Send("POST", "/sessions/"+session+"/cancel", ""), http.StatusConflict, protocol.ErrorCodeMachineOffline)

	// It has done some work without the server.
	assert.Equal(t, []string{prompted}, m.connect())
	assert.Equal(t, &protocol.Watch{Type: protocol.WatchTypeWatch, SessionID: session, On: true},
		testutil.Expect[*protocol.Watch](m.EdgeClient), "it does not know any more who watches")
	assert.Equal(t, []string{"machine online"}, next(t, page, 1))
	native := encode(t, protocol.PromptResult{NativeSessionID: "native"})
	m.settle(protocol.CommandsState{Seen: []protocol.SeenCommand{{CommandID: prompted, OK: true, Result: &native}}})
	assert.Equal(t, prompted, testutil.Expect[*protocol.CommandResultAck](m.EdgeClient).CommandID)
	assert.Equal(t, "done", c.status(prompted))
	m.reported(session, tracking(t, turn), tracked(message(t, 2, turn)), tracked(turnEnd(t, 3, turn)))
	assert.Equal(t, []string{"record agent_message", "record turn_end", "turn completed", "session idle"}, next(t, page, 4))

	// Now the prompt gets lost on the way. It is sent again, once.
	m.Close()
	m.waitUntil(false)
	m.connect()
	_, lost := m.prompt(b, session)
	m.disconnect()
	assert.Equal(t, []string{lost}, m.connect())
	m.settle(protocol.CommandsState{Unseen: []string{lost}})
	again, _ := command[protocol.PromptParams](m, protocol.CommandKindPrompt)
	assert.Equal(t, lost, again)
	m.done(lost, protocol.PromptResult{NativeSessionID: "native"})
	assert.Equal(t, 2, c.Number(`SELECT count(*) FROM command WHERE kind = 'prompt' AND status = 'done'`))
}

func TestCenter_StartsAgain_TheMachineAndThePagesGoOn(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	turn, prompted := m.prompt(b, session)
	first := tracked(message(t, 2, turn))
	m.reported(session, tracking(t, turn), first)

	c.stop()
	c.Execute(`UPDATE command SET status = 'sent' WHERE id = $1`, prompted) // as if it had been killed
	c.start()
	assert.Equal(t, "unknown", c.status(prompted), "nobody can know before the machine is back")
	assert.Equal(t, http.StatusOK, b.Send("GET", "/me", "").Code, "still signed in")
	page := c.watch(b, session)

	assert.Equal(t, []string{prompted}, m.connect())
	next(t, page, 1)
	m.settle(protocol.CommandsState{Running: []string{prompted}})
	c.WaitFor(`SELECT status = 'sent' FROM command WHERE id = $1`, prompted)
	// The confirmation of the first one may have been lost, so all come again.
	m.reported(session, first, tracked(message(t, 3, turn)), tracked(turnEnd(t, 4, turn)))
	assert.Equal(t, []string{"record agent_message", "record turn_end", "turn completed", "session idle"}, next(t, page, 4))
	assert.Equal(t, 4, c.Number(`SELECT count(*) FROM record`))
	m.done(prompted, protocol.PromptResult{NativeSessionID: "native"})
}

func TestCenter_TheMachineIsRemoved(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	page := c.watch(b, session)
	project := testutil.Decode[protocol.ProjectList](t, b.Send("GET", "/machines/"+m.id+"/projects", "")).Items[0].ID
	waiting := b.Sending("GET", "/projects/"+project+"/options?agent=codex", "")
	command[protocol.ListOptionsParams](m, protocol.CommandKindListOptions)

	require.Equal(t, http.StatusNoContent, b.Send("DELETE", "/machines/"+m.id, "").Code)
	m.ExpectClosed()
	testutil.RequireError(t, testutil.Receive(t, "the options", waiting), http.StatusNotFound, protocol.ErrorCodeMachineNotFound)
	first := next(t, page, 1)[0]
	if first == "machine offline" { // only if it is noticed before the machine is deleted
		first = next(t, page, 1)[0]
	}
	assert.Equal(t, "session removed", first)
	assert.Equal(t, []string{"machine removed"}, next(t, page, 1))

	m.dial()
	assert.Equal(t, protocol.HelloRejectedReasonCredentialInvalid, testutil.Expect[*protocol.HelloRejected](m.EdgeClient).Reason)
	m.ExpectClosed()
}

// Nothing else would wake the request then.
func TestCenter_TheMachineIsRemovedWhileItIsAway_NobodyWaitsForItAnyLonger(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	waiting := b.Sending("GET", "/projects/"+m.addProject(b).ID+"/options?agent=codex", "")
	command[protocol.ListOptionsParams](m, protocol.CommandKindListOptions)
	m.disconnect()
	testutil.MustWait(t, waiting)
	require.Equal(t, http.StatusNoContent, b.Send("DELETE", "/machines/"+m.id, "").Code)
	testutil.RequireError(t, testutil.Receive(t, "the options", waiting), http.StatusNotFound, protocol.ErrorCodeMachineNotFound)
}

func TestCenter_ASessionIsRemovedWhileTheMachineIsAway_ItIsClosedLater(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	turn, prompted := m.prompt(b, session) // or the machine would know nothing of the session
	m.done(prompted, protocol.PromptResult{NativeSessionID: "native"})
	m.reported(session, tracking(t, turn), tracked(turnEnd(t, 2, turn)))
	m.disconnect()
	require.Equal(t, http.StatusNoContent, b.Send("DELETE", "/sessions/"+session, "").Code)

	require.Empty(t, m.connect(), "it cannot be a command before the machine is there")
	m.settle(protocol.CommandsState{})
	id, params := command[protocol.CloseSessionParams](m, protocol.CommandKindCloseSession)
	assert.Equal(t, session, params.SessionID)
	m.done(id, struct{}{})

	m.disconnect()
	require.Empty(t, m.connect())
	m.settle(protocol.CommandsState{})
	m.report(session, tracked(message(t, 3, turn)))
	assert.Equal(t, session, testutil.Expect[*protocol.SessionGone](m.EdgeClient).SessionID)
	assert.Empty(t, m.Unexpected(), "told once")
}

func TestCenter_WebSocketOfAPage_NeedsALoginAndOurOrigin(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	for name, tc := range map[string]struct {
		header http.Header
		status int
	}{
		"nobody":         {http.Header{"Origin": {origin}}, http.StatusUnauthorized},
		"another page":   {http.Header{"Origin": {"https://evil.example"}, "Cookie": b.Header()["Cookie"]}, http.StatusForbidden},
		"without origin": {http.Header{"Cookie": b.Header()["Cookie"]}, http.StatusForbidden},
	} {
		_, res, err := testutil.TryDialWeb(t, c.url("/ws"), tc.header)
		require.Error(t, err, name)
		require.NotNil(t, res, "%s: %v", name, err)
		assert.Equal(t, tc.status, res.StatusCode, name)
	}
	page := b.Connect()
	require.Equal(t, http.StatusNoContent, b.Send("POST", "/logout", "").Code)
	assert.Equal(t, webws.StatusLoginEnded, page.ExpectClosed())
}

// Whoever is not signed in must not be able to fill the database with keys.
func TestCenter_KeysAreOnlyForThoseWhoAreSignedIn(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	require.Equal(t, http.StatusNoContent, b.Send("POST", "/logout", "").Code)
	testutil.RequireError(t, b.Send("POST", "/machines/"+m.id+"/projects", `{"path":"/a"}`), http.StatusUnauthorized, protocol.ErrorCodeUnauthorized)
	assert.Zero(t, c.Number(`SELECT count(*) FROM idempotency_key`))
}
