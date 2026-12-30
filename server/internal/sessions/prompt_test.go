//go:build integration

package sessions_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func ptr[T any](v T) *T { return &v }

func TestPrompt_StartsATurnAndTellsTheMachine(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.pass(time.Minute)
	const text = "  a secret <question>\n\U0001F642 "
	var response protocol.PromptResponse
	pushed := s.pushes(func() {
		response, _ = s.said(text)
	})
	assert.Equal(t, []string{"record user_message", "turn running", "session running"}, pushed)
	assert.Equal(t, protocol.PromptParams{
		SessionID: s.session, TurnID: response.TurnID, Text: text, Agent: "codex", Cwd: "/secret/place", TrackTools: ptr(true),
	}, paramsOf[protocol.PromptParams](s, response.CommandID))
	assert.Contains(t, string(s.machine.commands(protocol.CommandKindPrompt)[0].Params), `"nativeSessionId":null`)

	assert.Equal(t, []string{"- user_message"}, s.stored())
	assert.Equal(t, text, s.Text(`SELECT body->>'text' FROM record`))
	session := s.get()
	require.NotNil(t, session.CurrentTurn)
	assert.Equal(t, response.TurnID, session.CurrentTurn.ID)
	assert.Equal(t, protocol.TurnStatusRunning, session.CurrentTurn.Status)
	assert.EqualValues(t, "2026-01-02T03:05:05.000Z", session.UpdatedAt)

	s.changesNothing(func() { testutil.RequireError(t, s.say("more"), 409, protocol.ErrorCodeTurnInProgress) })
	s.done(response.CommandID, `{"nativeSessionId":"native"}`)
	s.report(ended(1, response.TurnID, "completed"))
	assert.Nil(t, s.get().CurrentTurn)
	second, _ := s.said("more")
	assert.Equal(t, 2, s.get().CurrentTurn.Index)
	assert.NotEqual(t, response.TurnID, second.TurnID)
}

func TestPrompt_CarriesWhatIsKnownOfTheSessionByThen(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.Execute(`UPDATE session SET chosen_options = '{"model":"a","mode":"m"}'`)
	first, params := s.said("one")
	assert.Nil(t, params.NativeSessionID)
	assert.Zero(t, params.LastSeq)
	assert.Equal(t, protocol.ChosenOptions{Model: ptr("a"), Mode: ptr("m")}, params.Options)

	s.done(first.CommandID, `{"nativeSessionId":"native"}`)
	s.report(message(1, first.TurnID, "n1"), ended(2, first.TurnID, "completed"))
	offered := options("b", "", "")
	require.NoError(t, s.info(protocol.SessionInfo{SessionID: s.session, Options: &offered}))

	_, params = s.said("two")
	assert.Equal(t, ptr("native"), params.NativeSessionID)
	assert.Equal(t, 2, params.LastSeq)
	assert.Equal(t, protocol.ChosenOptions{Model: ptr("b")}, params.Options)
}

// After a reconnect the machine reports the records first, and the results of the
// commands later. Without the native id, the agent would begin a new session that
// knows nothing of the first turn.
func TestPrompt_TheNativeIDIsStillOnItsWay_IsRefused(t *testing.T) {
	s := newSite(t, sessions.Options{})
	first, _ := s.said("one")
	s.report(ended(1, first.TurnID, "completed"))
	require.Nil(t, s.get().CurrentTurn)
	s.changesNothing(func() { testutil.RequireError(t, s.say("two"), 409, protocol.ErrorCodeTurnInProgress) })

	s.done(first.CommandID, `{"nativeSessionId":"native"}`)
	second, params := s.said("two")
	assert.Equal(t, ptr("native"), params.NativeSessionID)
	// From then on the results are not waited for.
	s.report(ended(2, second.TurnID, "completed"))
	_, params = s.said("three")
	assert.Equal(t, ptr("native"), params.NativeSessionID)
}

func TestPrompt_TheFirstOneIsCancelledBeforeItBegins_TheNextOneBeginsTheSession(t *testing.T) {
	s := newSite(t, sessions.Options{})
	first, _ := s.said("one")
	require.Equal(t, http.StatusAccepted, s.Send("POST", s.path("/cancel"), "").Code) // its outcome does not matter
	s.fail(first.CommandID, because(protocol.ErrorCodeNoTurnInProgress))
	_, params := s.said("two")
	assert.Nil(t, params.NativeSessionID)
}

// The machine handles commands in their order, and sets every option of a prompt
// again: an old value would undo what the user has just changed.
func TestPrompt_WhileOptionsAreChanged_CarriesTheNewValues(t *testing.T) {
	for name, tt := range map[string]struct {
		change func(s *site)
		want   protocol.ChosenOptions
	}{
		"nothing": {func(*site) {}, protocol.ChosenOptions{Model: ptr("a"), Mode: ptr("m")}},
		"one change": {
			func(s *site) { s.setOption("model", "b") },
			protocol.ChosenOptions{Model: ptr("b"), Mode: ptr("m")},
		},
		"the same option twice": {
			func(s *site) { s.setOption("model", "z"); s.setOption("model", "b") },
			protocol.ChosenOptions{Model: ptr("b"), Mode: ptr("m")},
		},
		"two options": {
			func(s *site) { s.setOption("model", "b"); s.setOption("effort", "high") },
			protocol.ChosenOptions{Model: ptr("b"), Mode: ptr("m"), Effort: ptr("high")},
		},
		"a change that has failed": {
			func(s *site) { s.fail(s.setOption("model", "b"), because(protocol.ErrorCodeOptionInvalid)) },
			protocol.ChosenOptions{Model: ptr("a"), Mode: ptr("m")},
		},
		"a change that has not arrived": {
			func(s *site) {
				id := s.setOption("model", "b")
				s.reconnect()
				s.pass(time.Hour)
				s.unseen(id)
			},
			protocol.ChosenOptions{Model: ptr("a"), Mode: ptr("m")},
		},
		"the second of two has failed": {
			func(s *site) {
				s.setOption("model", "b")
				s.fail(s.setOption("model", "c"), because(protocol.ErrorCodeOptionInvalid))
			},
			protocol.ChosenOptions{Model: ptr("b"), Mode: ptr("m")},
		},
		"newer success supersedes an older change still awaiting reconciliation": {
			func(s *site) {
				s.setOption("model", "z")
				s.setOption("effort", "high")
				s.done(s.setOption("model", "b"), encoded(protocol.SetOptionResult{Options: options("c", "", "")}))
			},
			protocol.ChosenOptions{Model: ptr("c"), Effort: ptr("high")},
		},
		"a change that is done": {
			func(s *site) {
				s.done(s.setOption("model", "b"), encoded(protocol.SetOptionResult{Options: options("c", "", "")}))
			},
			protocol.ChosenOptions{Model: ptr("c")},
		},
		"a change in another session": {
			func(s *site) {
				own := s.session
				s.session = s.addSession(s.machine.id)
				s.setOption("model", "b")
				s.session = own
			},
			protocol.ChosenOptions{Model: ptr("a"), Mode: ptr("m")},
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			s.begun()
			tt.change(s)
			stored := s.get().ChosenOptions
			_, params := s.said("a secret question")
			assert.Equal(t, tt.want, params.Options)
			assert.Equal(t, stored, s.get().ChosenOptions, "that is for the result to change")
		})
	}
}

func TestPrompt_MachineOffline_StoresNothing(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.machine.setConnected(false)
	s.changesNothing(func() { testutil.RequireError(t, s.say("a secret question"), 409, protocol.ErrorCodeMachineOffline) })
	s.machine.setConnected(true)
	s.said("a secret question")
}

func TestPrompt_ManyAtOnce_OnlyOneStartsATurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	all := make([]*httptest.ResponseRecorder, 20)
	atOnce(len(all), func(i int) { all[i] = s.say("a secret question") })
	assert.Equal(t, 1, count(all, http.StatusAccepted))
	for _, res := range all {
		if res.Code != http.StatusAccepted {
			testutil.RequireError(t, res, 409, protocol.ErrorCodeTurnInProgress)
		}
	}
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM turn`))
	assert.Equal(t, []string{"- user_message"}, s.stored())
	assert.Len(t, s.machine.commands(protocol.CommandKindPrompt), 1)
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM command`))
}

func TestCancel(t *testing.T) {
	s := newSite(t, sessions.Options{})
	cancel := func() *httptest.ResponseRecorder { return s.Send("POST", s.path("/cancel"), "") }
	s.changesNothing(func() { testutil.RequireError(t, cancel(), 409, protocol.ErrorCodeNoTurnInProgress) })

	prompt, _ := s.said("a secret question")
	for range 2 { // again is no error
		id := testutil.Decode[protocol.CommandAccepted](t, cancel()).CommandID
		assert.Equal(t, protocol.CancelParams{SessionID: s.session, TurnID: prompt.TurnID}, paramsOf[protocol.CancelParams](s, id))
	}
	assert.Len(t, s.machine.commands(protocol.CommandKindCancel), 2)
	assert.Equal(t, protocol.TurnStatusRunning, s.get().CurrentTurn.Status, "until the machine has ended it")

	s.machine.setConnected(false)
	s.changesNothing(func() { testutil.RequireError(t, cancel(), 409, protocol.ErrorCodeMachineOffline) })
	s.machine.setConnected(true)
	s.report(ended(1, prompt.TurnID, "cancelled"))
	s.changesNothing(func() { testutil.RequireError(t, cancel(), 409, protocol.ErrorCodeNoTurnInProgress) })
}

func (s *site) reply(approvalID, optionID string) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.Send("POST", s.path("/approvals/"+url.PathEscape(approvalID)+"/answer"), encoded(protocol.AnswerApprovalRequest{OptionID: optionID}))
}

func TestAnswer_IsGivenToTheMachine_AndTheApprovalStaysPendingUntilItSaysSo(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(requested(1, turn, "a1"))

	var accepted protocol.CommandAccepted
	assert.Empty(t, s.pushes(func() { accepted = testutil.Decode[protocol.CommandAccepted](t, s.reply("a1", "no")) }))
	assert.Equal(t, protocol.AnswerApprovalParams{SessionID: s.session, ApprovalID: "a1", OptionID: "no"},
		paramsOf[protocol.AnswerApprovalParams](s, accepted.CommandID))
	assert.Equal(t, "pending", s.approval("a1").Status)
	s.changesNothing(func() { testutil.RequireError(t, s.reply("a1", "yes"), 409, protocol.ErrorCodeApprovalNotPending) })

	s.report(answered(2, turn, "a1", "no"))
	s.changesNothing(func() { testutil.RequireError(t, s.reply("a1", "yes"), 409, protocol.ErrorCodeApprovalNotPending) })
}

func TestAnswer_Refused(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(requested(1, turn, "a1"), requested(2, turn, "a2"), expired(3, turn, "a2"))
	other := s.addSession(s.machine.id)
	s.changesNothing(func() {
		testutil.RequireError(t, s.reply("a1", "maybe"), 400, protocol.ErrorCodeInvalidRequest)
		testutil.RequireError(t, s.reply("a2", "yes"), 409, protocol.ErrorCodeApprovalNotPending)
		for _, id := range []string{"a3", "\x00", "a1\x00", "\xff"} {
			testutil.RequireError(t, s.reply(id, "yes"), 409, protocol.ErrorCodeApprovalNotPending)
		}
		testutil.RequireError(t, s.Send("POST", "/sessions/"+other+"/approvals/a1/answer", `{"optionId":"yes"}`), 409, protocol.ErrorCodeApprovalNotPending)
		s.machine.setConnected(false)
		testutil.RequireError(t, s.reply("a1", "yes"), 409, protocol.ErrorCodeMachineOffline)
	})

	// Neither the wrong option nor the offline machine has taken it.
	s.machine.setConnected(true)
	accepted := testutil.Decode[protocol.CommandAccepted](t, s.reply("a1", "yes"))
	// If the answer is not given after all, the user can try again.
	s.fail(accepted.CommandID, because(protocol.ErrorCodeInternal))
	assert.Equal(t, http.StatusAccepted, s.reply("a1", "no").Code)
}

func TestAnswer_DuplicateOptionIDsBlockTheWholeApproval(t *testing.T) {
	allow := protocol.ApprovalOption{OptionID: "choice", Kind: "allow_once", Label: "Allow"}
	reject := protocol.ApprovalOption{OptionID: "choice", Kind: "reject_once", Label: "Reject"}
	other := protocol.ApprovalOption{OptionID: "other", Kind: "reject_once", Label: "No"}
	for _, tt := range []struct {
		name    string
		options []protocol.ApprovalOption
	}{
		{"different meanings", []protocol.ApprovalOption{allow, other, reject}},
		{"a repeated choice after another option", []protocol.ApprovalOption{other, reject, reject}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			s.report(record(1, turn, "approval_requested", protocol.ApprovalRequestedBody{
				ApprovalID: "ambiguous", ToolKind: "execute", Title: "Run", Options: tt.options,
			}), requested(2, turn, "normal"))
			s.changesNothing(func() {
				for _, choice := range []string{"choice", "other"} {
					testutil.RequireError(t, s.reply("ambiguous", choice), http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
				}
			})
			// The original approval is still readable and a separate one is not blocked.
			page := s.page("")
			require.Len(t, page.Records, 2)
			var body protocol.ApprovalBody
			require.NoError(t, json.Unmarshal(page.Records[0].Body, &body))
			assert.Equal(t, tt.options, body.Options)
			assert.Equal(t, "pending", s.approval("ambiguous").Status)
			assert.Equal(t, http.StatusAccepted, s.reply("normal", "no").Code)
		})
	}
}

func TestAnswer_ManyAtOnce_OnlyOneIsGiven(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.report(requested(1, s.startTurn(), "a1"))
	all := make([]*httptest.ResponseRecorder, 20)
	atOnce(len(all), func(i int) { all[i] = s.reply("a1", []string{"yes", "no"}[i%2]) })
	assert.Equal(t, 1, count(all, http.StatusAccepted))
	for _, res := range all {
		if res.Code != http.StatusAccepted {
			testutil.RequireError(t, res, 409, protocol.ErrorCodeApprovalNotPending)
		}
	}
	assert.Len(t, s.machine.commands(protocol.CommandKindAnswerApproval), 1)
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM command`))
}

// The machine makes the ids up.
func TestAnswer_AnyCharacterInTheIDOfTheApproval(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	for i, id := range []string{"a/b", "a b", "a%2Fb", "a?b#c", "审批", "..", "a+b", "%"} {
		s.report(requested(i+1, turn, id))
		accepted := testutil.Decode[protocol.CommandAccepted](t, s.reply(id, "yes"))
		assert.Equal(t, id, paramsOf[protocol.AnswerApprovalParams](s, accepted.CommandID).ApprovalID)
	}
}

func (s *site) choose(option protocol.OptionID, value string) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.Send("POST", s.path("/options"), encoded(protocol.SetOptionRequest{Option: option, Value: value}))
}

func TestOptions_BeforeTheFirstPrompt_AreOnlyStored(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.machine.setConnected(false)
	assert.Equal(t, []string{"session idle"}, s.pushes(func() {
		session := testutil.Decode[protocol.Session](t, s.choose("model", "a"))
		assert.Equal(t, protocol.ChosenOptions{Model: ptr("a")}, session.ChosenOptions)
	}))
	session := testutil.Decode[protocol.Session](t, s.choose("effort", "high"))
	assert.Equal(t, protocol.ChosenOptions{Model: ptr("a"), Effort: ptr("high")}, session.ChosenOptions)
	assert.Equal(t, s.get(), session)
	assert.Zero(t, s.Number(`SELECT count(*) FROM command`))

	s.machine.setConnected(true)
	_, params := s.said("a secret question")
	assert.Equal(t, session.ChosenOptions, params.Options)
	s.changesNothing(func() { testutil.RequireError(t, s.choose("model", "b"), 409, protocol.ErrorCodeTurnInProgress) })
}

// On a reconnect the first turn can end before the machine gives its native id.
// A choice stored only on the server then would be lost with the next session_info.
func TestOptions_TheNativeIDIsStillOnItsWay_IsRefused(t *testing.T) {
	s := newSite(t, sessions.Options{})
	first, _ := s.said("one")
	s.report(ended(1, first.TurnID, "completed"))
	require.Nil(t, s.get().CurrentTurn)
	s.changesNothing(func() { testutil.RequireError(t, s.choose("mode", "ask"), 409, protocol.ErrorCodeTurnInProgress) })

	s.done(first.CommandID, `{"nativeSessionId":"native"}`)
	id, answered := s.choosing("b")
	assert.Equal(t, "native", paramsOf[protocol.SetOptionParams](s, id).NativeSessionID)
	s.done(id, encoded(protocol.SetOptionResult{Options: options("b", "", "")}))
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the answer", answered).Code)
}

// Either the choice is there before the first prompt, which takes it along, or it is
// refused.
func TestOptions_WithTheFirstPromptAtOnce_NoChoiceGetsLost(t *testing.T) {
	s := newSite(t, sessions.Options{})
	for range 20 {
		s.session = s.addSession(s.machine.id)
		var chosen, prompted *httptest.ResponseRecorder
		atOnce(2, func(i int) {
			if i == 0 {
				chosen = s.choose("model", "a")
			} else {
				prompted = s.say("a secret question")
			}
		})
		sent := paramsOf[protocol.PromptParams](s, testutil.Decode[protocol.PromptResponse](t, prompted).CommandID)
		if chosen.Code == http.StatusOK {
			assert.Equal(t, ptr("a"), sent.Options.Model)
		} else {
			testutil.RequireError(t, chosen, 409, protocol.ErrorCodeTurnInProgress)
			assert.Nil(t, sent.Options.Model)
		}
	}
}

// begun gives the session a native id, as the first prompt does.
func (s *site) begun() {
	s.t.Helper()
	s.Execute(`UPDATE session SET native_session_id = 'native', chosen_options = '{"model":"a","mode":"m"}' WHERE id = $1`, s.session)
}

// choosing starts to change the model, and returns once the machine has been told.
func (s *site) choosing(value string, options ...testutil.RequestOption) (commandID string, answered <-chan *httptest.ResponseRecorder) {
	s.t.Helper()
	before := len(s.machine.commands(protocol.CommandKindSetOption))
	answered = s.Sending("POST", s.path("/options"), encoded(protocol.SetOptionRequest{Option: "model", Value: value}), options...)
	require.Eventually(s.t, func() bool { return len(s.machine.commands(protocol.CommandKindSetOption)) > before }, timeout, time.Millisecond)
	return s.machine.commands(protocol.CommandKindSetOption)[before].CommandID, answered
}

func TestOptions_ModeNotReconciled_WaitsForTheMachine(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	mode := s.setOption("mode", "wide")
	s.reconnect()
	s.pass(time.Minute)
	s.changesNothing(func() { testutil.RequireError(t, s.say("one message"), 409, protocol.ErrorCodeMachineOffline) })
	s.changesNothing(func() { testutil.RequireError(t, s.choose("model", "b"), 409, protocol.ErrorCodeMachineOffline) })
	s.unseen(mode)
	_, prompt := s.said("once it is known")
	assert.Equal(t, ptr("m"), prompt.Options.Mode)
}

func TestPrompt_Resent_DoesNotChangeModeWhenTheEarlierChoiceDidNotArrive(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	change := s.setOption("mode", "ask")
	s.pass(5 * time.Second)
	resp, original := s.said("only under the requested mode")
	require.Equal(t, ptr("ask"), original.Options.Mode)
	s.reconnect()
	s.pass(26 * time.Second)
	s.unseen(change, resp.CommandID)
	assert.Equal(t, "undelivered", s.commandStatus(change))
	assert.Equal(t, "undelivered", s.commandStatus(resp.CommandID))
	assert.Equal(t, 1, s.machine.times(resp.CommandID))
	assert.Equal(t, "failed", s.turn(resp.TurnID).Status)
}

func TestOptions_ChangingAnotherOption_CarriesInFlightMode(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	s.setOption("mode", "ask")
	id, answered := s.choosing("b")
	got := paramsOf[protocol.SetOptionParams](s, id)
	assert.Equal(t, ptr("ask"), got.Options.Mode)
	s.done(id, encoded(protocol.SetOptionResult{Options: options("b", "", "ask")}))
	testutil.Receive(t, "the answer", answered)
}

func TestPrompt_Resent_FirstMessageKeepsTheUsersChoice(t *testing.T) {
	s := newSite(t, sessions.Options{})
	require.Equal(t, http.StatusOK, s.choose("mode", "ask").Code)
	resp, original := s.said("only the first choice")
	require.Nil(t, original.NativeSessionID)
	s.reconnect()
	// While the first command has not arrived, a previously opened adapter
	// can still report its older settings. The user could not edit the mode.
	previous := options("a", "low", "auto")
	require.NoError(t, s.info(protocol.SessionInfo{SessionID: s.session, Options: &previous}))
	s.unseen(resp.CommandID)
	sent := s.machine.commands(protocol.CommandKindPrompt)
	require.Len(t, sent, 2)
	assert.JSONEq(t, encoded(original), string(sent[1].Params))
}

func TestPrompt_Resent_AppliesCurrentOptions(t *testing.T) {
	for name, tt := range map[string]struct {
		change func(*site)
		want   string
	}{
		"confirmed while the prompt was missing": {func(s *site) {
			s.reconnect()
			s.done(s.setOption("mode", "ask"), encoded(protocol.SetOptionResult{Options: options("a", "", "ask")}))
		}, "ask"},
		"on its way before the prompt is sent again": {func(s *site) {
			s.reconnect()
			s.setOption("mode", "ask")
		}, "ask"},
		"the later change has not been sent again either": {func(s *site) {
			s.setOption("mode", "wide")
			s.reconnect()
		}, "m"},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			s.begun()
			resp, original := s.said("one message")
			tt.change(s)
			s.unseen(resp.CommandID)
			sent := s.machine.commands(protocol.CommandKindPrompt)
			require.Len(t, sent, 2)
			assert.Equal(t, resp.CommandID, sent[1].CommandID)
			original.Options.Mode = ptr(tt.want)
			assert.JSONEq(t, encoded(original), string(sent[1].Params))
			assert.JSONEq(t, string(sent[1].Params), s.Text("SELECT params::text FROM command WHERE id = $1", resp.CommandID))
		})
	}
}

func TestOptions_Resent_AppliesCurrentOptionsWhenReopeningTheAgent(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	id, answered := s.choosing("b")
	original := paramsOf[protocol.SetOptionParams](s, id)
	s.reconnect()
	s.done(s.setOption("mode", "ask"), encoded(protocol.SetOptionResult{Options: options("a", "", "ask")}))
	s.unseen(id)
	sent := s.machine.commands(protocol.CommandKindSetOption)
	require.Len(t, sent, 3)
	assert.Equal(t, id, sent[2].CommandID)
	original.Options.Mode = ptr("ask")
	assert.JSONEq(t, encoded(original), string(sent[2].Params))
	assert.JSONEq(t, string(sent[2].Params), s.Text("SELECT params::text FROM command WHERE id = $1", id))
	s.done(id, encoded(protocol.SetOptionResult{Options: options("b", "", "ask")}))
	testutil.Receive(t, "the answer", answered)
}

func TestOptions_OnceTheAgentHasTheSession_TheMachineChangesThem(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	id, answered := s.choosing("b")
	assert.Equal(t, protocol.SetOptionParams{
		SessionID: s.session, Agent: "codex", Cwd: "/secret/place", NativeSessionID: "native",
		Options: protocol.ChosenOptions{Model: ptr("a"), Mode: ptr("m")}, Option: "model", Value: "b",
	}, paramsOf[protocol.SetOptionParams](s, id))
	testutil.MustWait(t, answered)
	assert.Equal(t, ptr("a"), s.get().ChosenOptions.Model, "not before the machine has done it")

	s.done(id, encoded(protocol.SetOptionResult{Options: options("b", "", "")}))
	session := testutil.Decode[protocol.Session](t, testutil.Receive(t, "the answer", answered))
	assert.Equal(t, protocol.ChosenOptions{Model: ptr("b")}, session.ChosenOptions)
	assert.Equal(t, ptr(options("b", "", "")), session.Options)
	assert.Equal(t, s.get(), session)
}

func TestOptions_TheMachineDoesNotChangeThem_TheAnswerSaysWhy(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	s.machine.setConnected(false)
	s.changesNothing(func() { testutil.RequireError(t, s.choose("model", "b"), 409, protocol.ErrorCodeMachineOffline) })
	s.machine.setConnected(true)

	id, answered := s.choosing("b")
	s.fail(id, because(protocol.ErrorCodeOptionInvalid))
	testutil.RequireError(t, testutil.Receive(t, "the answer", answered), 422, protocol.ErrorCodeOptionInvalid)

	id, answered = s.choosing("b")
	s.reconnect()
	s.pass(time.Hour)
	s.unseen(id)
	testutil.RequireError(t, testutil.Receive(t, "the answer", answered), 504, protocol.ErrorCodeCommandUndelivered)
	assert.Equal(t, ptr("a"), s.get().ChosenOptions.Model)
}

func TestOptions_NoResult_IsUnknownInTheEnd(t *testing.T) {
	pool := testutil.NewDB(t)
	s := newSiteOn(t, pool, pool, sessions.Options{}, commands.Options{RunLimit: time.Millisecond})
	s.begun()
	_, answered := s.choosing("b")
	testutil.RequireError(t, testutil.Receive(t, "the answer", answered), 504, protocol.ErrorCodeCommandResultUnknown)
}

// The machine has changed the option by then. An answer with the status 500 would not be
// kept, so that the page, which repeats the request, would have it changed once more. In
// the meantime somebody else can have chosen another value.
func TestOptions_TheSessionCannotBeReadAfterwards_IsNotChangedAgain(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	id, answered := s.choosing("b", testutil.WithKey("k"))
	var release func()
	s.machine.onAck = func() { // everything is stored by then
		s.sessions.SetTimeout(100 * time.Millisecond)
		release = s.Lock(`LOCK TABLE turn IN ACCESS EXCLUSIVE MODE`)
	}
	s.done(id, encoded(protocol.SetOptionResult{Options: options("b", "", "")}))
	testutil.RequireError(t, testutil.Receive(t, "the answer", answered), 504, protocol.ErrorCodeCommandResultUnknown)
	release()

	again := s.Sending("POST", s.path("/options"), encoded(protocol.SetOptionRequest{Option: "model", Value: "b"}), testutil.WithKey("k"))
	testutil.RequireError(t, testutil.Receive(t, "the answer to the same request", again), 504, protocol.ErrorCodeCommandResultUnknown)
	assert.Len(t, s.machine.commands(protocol.CommandKindSetOption), 1)
	assert.Equal(t, ptr("b"), s.get().ChosenOptions.Model)
}

// These say that something has gone wrong, and not that nothing has happened: the edge
// program reports internal if the agent does not answer in time, which can still change the
// option later. As above, a 500 would have it changed once more.
func TestOptions_TheMachineFailsAtIt_ItMayBeChangedAllTheSame(t *testing.T) {
	broken := options("b\x00", "", "") // which the database does not take
	for name, ends := range map[string]func(s *site, id string){
		"internal":            func(s *site, id string) { s.fail(id, because(protocol.ErrorCodeInternal)) },
		"storage_error":       func(s *site, id string) { s.fail(id, because(protocol.ErrorCodeStorageError)) },
		"it makes no sense":   func(s *site, id string) { s.done(id, `{"options":"secret"}`) },
		"it cannot be stored": func(s *site, id string) { s.done(id, encoded(protocol.SetOptionResult{Options: broken})) },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			s.begun()
			id, answered := s.choosing("b", testutil.WithKey("k"))
			ends(s, id)
			first := testutil.Receive(t, "the answer", answered)
			testutil.RequireError(t, first, 504, protocol.ErrorCodeCommandResultUnknown)
			assert.Equal(t, "failed", s.commandStatus(id))
			assert.Contains(t, s.log.String(), `"msg":"an option may be changed, although the machine reports a failure","session":"`+s.session+`","command":"`+id+`"`)

			again := s.Sending("POST", s.path("/options"), encoded(protocol.SetOptionRequest{Option: "model", Value: "b"}), testutil.WithKey("k"))
			assert.Equal(t, first.Body.String(), testutil.Receive(t, "the answer to the same request", again).Body.String())
			assert.Len(t, s.machine.commands(protocol.CommandKindSetOption), 1)
		})
	}
}

// The option is changed then, and the answer to this request is kept.
func TestOptions_TheServerStopsWhenTheResultIsThere_AnswersWithIt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	ctx, stop := testutil.Stoppable(t)
	id, answered := s.choosing("b", testutil.WithKey("k"), testutil.Until(ctx))
	s.machine.onAck = stop
	s.done(id, encoded(protocol.SetOptionResult{Options: options("b", "", "")}))
	session := testutil.Decode[protocol.Session](t, testutil.Receive(t, "the answer", answered))
	assert.Equal(t, ptr("b"), session.ChosenOptions.Model)
	assert.Equal(t, s.get(), session)
}

func TestTitle_IsThatOfTheUserFromThenOn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	rename := func(title string) *httptest.ResponseRecorder {
		return s.Send("PATCH", s.path(""), encoded(protocol.UpdateSessionRequest{Title: title}))
	}
	assert.Equal(t, []string{"session idle"}, s.pushes(func() {
		assert.Equal(t, ptr("secret 标题"), testutil.Decode[protocol.Session](t, rename("  secret 标题 ")).Title)
	}))
	require.NoError(t, s.info(protocol.SessionInfo{SessionID: s.session, Title: ptr("from the agent")}))
	assert.Equal(t, ptr("secret 标题"), s.get().Title)

	turn := s.startTurn()
	session := testutil.Decode[protocol.Session](t, rename("while it works"))
	require.NotNil(t, session.CurrentTurn)
	assert.Equal(t, turn, session.CurrentTurn.ID)
	assert.Equal(t, s.get(), session)
}

func TestToolHistory_PromptChoosesTrackingBeforeSending(t *testing.T) {
	s := newSite(t, sessions.Options{})
	response, params := s.said("go")
	require.Equal(t, ptr(true), params.TrackTools)
	require.Equal(t, "pending", s.turn(response.TurnID).ToolMode)
	assert.EqualValues(t, 1, s.turn(response.TurnID).Revision)
	s.report(track(1, response.TurnID), tool(2, response.TurnID, "call", "pending"))
	require.Equal(t, "enabled", s.turn(response.TurnID).ToolMode)
	assert.EqualValues(t, 2, s.turn(response.TurnID).Revision)
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_call WHERE revision=2"))
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM record WHERE revision>0"))
}

func TestToolHistory_OnlyTheNewTurnOfALegacySessionIsTracked(t *testing.T) {
	s := newSite(t, sessions.Options{})
	// The pre-upgrade command has no trackTools property. It can still
	// arrive on a new connection, together with its original records.
	old, cmd := s.prompt()
	require.Nil(t, paramsOf[protocol.PromptParams](s, cmd).TrackTools)
	s.done(cmd, `{"nativeSessionId":"thread"}`)
	s.report(message(1, old, "previous"), ended(2, old, "completed"))
	next, params := s.said("continue")
	require.Equal(t, ptr(true), params.TrackTools)
	assert.Equal(t, ptr("thread"), params.NativeSessionID)
	assert.Equal(t, 2, params.LastSeq)
	s.done(next.CommandID, `{"nativeSessionId":"thread"}`)
	s.report(track(3, next.TurnID), tool(4, next.TurnID, "one", "succeeded"), tracked(ended(5, next.TurnID, "completed")))

	coverage := map[string]protocol.TurnOutcomeCoverage{}
	for _, row := range s.history().Turns {
		coverage[row.TurnID] = row.Body.Coverage
	}
	assert.Equal(t, map[string]protocol.TurnOutcomeCoverage{old: "legacy", next.TurnID: "complete"}, coverage)
	assert.Equal(t, next.TurnID, s.Text("SELECT turn_id FROM tool_call"))
	assert.Zero(t, s.Number("SELECT count(*) FROM tool_segment WHERE turn_id=$1", old))
}
