//go:build integration

package sessions_test

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestPrompt_Done_StoresTheNativeSession(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	assert.Empty(t, s.pushes(func() { s.done(prompt, `{"nativeSessionId":"n1"}`) }), "no page shows it")
	assert.Equal(t, "n1", *s.row().NativeSessionID)
	assert.Equal(t, "running", s.turn(turn).Status)
	assert.Empty(t, s.stored())

	// A short turn can be over before the result is there.
	s.report(ended(1, turn, "completed"))
	turn, prompt = s.prompt()
	s.report(ended(2, turn, "completed"))
	assert.Empty(t, s.pushes(func() { s.done(prompt, `{"nativeSessionId":"n2"}`) }))
	assert.Equal(t, "n2", *s.row().NativeSessionID)
	assert.Equal(t, "completed", s.turn(turn).Status)
	assert.Equal(t, []string{"1 turn_end completed", "2 turn_end completed"}, s.stored())
}

func TestPrompt_Failed_EndsTheTurnWithTheReason(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	s.pass(time.Minute)
	option := protocol.OptionIDModel
	assert.Equal(t, []string{"record notice", "record turn_end", "turn failed", "session idle"}, s.pushes(func() {
		s.fail(prompt, protocol.ErrorDetail{Code: protocol.ErrorCodeOptionInvalid, Message: "no secret model", Option: &option})
	}))
	assert.Equal(t, []string{"- notice option_invalid", "- turn_end failed"}, s.stored())
	assert.JSONEq(t, `{"code":"option_invalid","message":"no secret model","option":"model"}`,
		s.Text(`SELECT body::text FROM record WHERE kind = 'notice'`))
	assert.Equal(t, protocol.FormatTime(s.clock()), last[protocol.RecordPush](s).Record.At)
	assert.Positive(t, s.Number(`SELECT min(body_size) FROM record`))
	assert.True(t, s.clock().Equal(*s.turn(turn).EndedAt))
	assert.True(t, s.clock().Equal(s.row().UpdatedAt))
	assert.Nil(t, s.turn(turn).Usage)

	// What the machine still reports about it has its place, but does not end it again.
	s.report(message(1, turn, "n1"), ended(2, turn, "completed"))
	assert.Equal(t, []string{"- notice option_invalid", "- turn_end failed", "1 agent_message n1"}, s.stored())
}

func TestPrompt_FailedAfterTheCancel_EndsTheTurnWithoutANotice(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	cancel := s.cancel(turn)
	assert.Equal(t, []string{"record turn_end", "turn cancelled", "session idle"},
		s.pushes(func() { s.fail(prompt, because(protocol.ErrorCodeNoTurnInProgress)) }))
	assert.Empty(t, s.pushes(func() { s.done(cancel, `{}`) }))
	assert.Equal(t, []string{"- turn_end cancelled"}, s.stored())
	assert.Equal(t, "cancelled", s.turn(turn).Status)
}

func TestPrompt_FailedForAnotherReasonWhileItIsBeingCancelled_KeepsTheReason(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	s.cancel(turn)
	s.fail(prompt, because(protocol.ErrorCodeAdapterExited))
	assert.Equal(t, []string{"- notice adapter_exited", "- turn_end failed"}, s.stored())
}

func TestPrompt_FailedAfterTheTurnEnd_ChangesNothing(t *testing.T) {
	for _, code := range []protocol.ErrorCode{protocol.ErrorCodeAdapterExited, protocol.ErrorCodeNoTurnInProgress} {
		s := newSite(t, sessions.Options{})
		turn, prompt := s.prompt()
		s.report(ended(1, turn, "interrupted"))
		assert.Empty(t, s.pushes(func() { s.fail(prompt, because(code)) }))
		assert.Equal(t, []string{"1 turn_end interrupted"}, s.stored())
		assert.Equal(t, "failed", s.commandStatus(prompt))
	}
}

// The database refuses what the machine has answered, so the command fails instead.
func TestPrompt_ResultCannotBeStored_EndsTheTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	s.refuse("session", `NEW.native_session_id IS NOT NULL`)
	s.done(prompt, `{"nativeSessionId":"n1"}`)
	assert.Equal(t, "failed", s.commandStatus(prompt))
	assert.Equal(t, []string{"- notice internal", "- turn_end failed"}, s.stored())
	assert.Equal(t, "failed", s.turn(turn).Status)
}

func TestPrompt_TheDatabaseBreaksOff_EndsTheTurnWhenTheResultComesAgain(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	s.cut("turn", `NEW.ended_at IS NOT NULL`)
	assert.Empty(t, s.pushes(func() { require.Error(t, s.result(prompt, because(protocol.ErrorCodeAdapterExited))) }))
	assert.Empty(t, s.stored())
	s.heal("turn")
	s.fail(prompt, because(protocol.ErrorCodeAdapterExited))
	s.fail(prompt, because(protocol.ErrorCodeAdapterExited))
	assert.Equal(t, []string{"- notice adapter_exited", "- turn_end failed"}, s.stored())
	assert.Equal(t, "failed", s.turn(turn).Status)
}

func TestPrompt_HasNotArrived(t *testing.T) {
	for name, tt := range map[string]struct {
		before   func(s *site, turn string) // after the machine is back
		sent     int                        // how often in the end
		status   string
		turn     string
		stored   []string
		followed []string // the pushes
	}{
		"in time": {
			before: func(*site, string) {},
			sent:   2, status: "sent", turn: "running", stored: []string{}, followed: []string{},
		},
		"too late": {
			before: func(s *site, _ string) { s.pass(time.Minute) },
			sent:   1, status: "undelivered", turn: "failed", stored: []string{"- notice command_undelivered", "- turn_end failed"},
			followed: []string{"record notice", "record turn_end", "turn failed", "session idle"},
		},
		"the user cancels before that": {
			before: func(s *site, turn string) { s.cancel(turn) },
			sent:   1, status: "undelivered", turn: "cancelled", stored: []string{"- turn_end cancelled"},
			followed: []string{"record turn_end", "turn cancelled", "session idle"},
		},
		"the user cancels before that, too late": {
			before: func(s *site, turn string) { s.pass(time.Minute); s.cancel(turn) },
			sent:   1, status: "undelivered", turn: "cancelled", stored: []string{"- turn_end cancelled"},
			followed: []string{"record turn_end", "turn cancelled", "session idle"},
		},
		"the cancel has found no turn": {
			before: func(s *site, turn string) { s.fail(s.cancel(turn), because(protocol.ErrorCodeNoTurnInProgress)) },
			sent:   1, status: "undelivered", turn: "interrupted", stored: []string{"- turn_end interrupted"}, followed: []string{},
		},
		"the machine has ended the turn": { // which it should not say about a prompt that it has not got
			before: func(s *site, turn string) { s.report(ended(1, turn, "completed")) },
			sent:   1, status: "undelivered", turn: "completed", stored: []string{"1 turn_end completed"}, followed: []string{},
		},
		"the cancel has failed otherwise": {
			before: func(s *site, turn string) { s.fail(s.cancel(turn), because(protocol.ErrorCodeInternal)) },
			sent:   2, status: "sent", turn: "running", stored: []string{}, followed: []string{},
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn, prompt := s.prompt()
			s.reconnect()
			tt.before(s, turn)
			assert.Equal(t, tt.followed, s.pushes(func() { s.unseen(prompt) }))
			assert.Equal(t, tt.sent, s.machine.times(prompt))
			assert.Equal(t, tt.status, s.commandStatus(prompt))
			assert.Equal(t, tt.turn, s.turn(turn).Status)
			assert.Equal(t, tt.stored, s.stored())
		})
	}
}

// The machine has got neither: the turn is over, and the cancel may go to it.
func TestPrompt_NeitherItNorItsCancelHasArrived_IsNotSentAgain(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	cancel := s.cancel(turn)
	s.reconnect()
	s.unseen(cancel, prompt)
	assert.Equal(t, 1, s.machine.times(prompt))
	assert.Equal(t, 2, s.machine.times(cancel))
	assert.Equal(t, "cancelled", s.turn(turn).Status)
	assert.Empty(t, s.pushes(func() { s.fail(cancel, because(protocol.ErrorCodeNoTurnInProgress)) }))
	assert.Equal(t, []string{"- turn_end cancelled"}, s.stored())
}

// The machine was still busy with the prompt when it answered the cancel, and has lost it
// since. The user has cancelled it all the same.
func TestPrompt_HasNotArrived_ItsCancelFoundNoTurnBeforeTheReconnect_IsNotSentAgain(t *testing.T) {
	for name, passed := range map[string]time.Duration{"in time": 0, "too late": time.Minute} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn, prompt := s.prompt()
			s.fail(s.cancel(turn), because(protocol.ErrorCodeNoTurnInProgress))
			require.Equal(t, "running", s.turn(turn).Status)
			s.reconnect()
			s.pass(passed)
			assert.Equal(t, []string{"record turn_end", "turn cancelled", "session idle"}, s.pushes(func() { s.unseen(prompt) }))
			assert.Equal(t, 1, s.machine.times(prompt))
			assert.Equal(t, "undelivered", s.commandStatus(prompt))
			assert.Equal(t, []string{"- turn_end cancelled"}, s.stored())
			s.said("the next one")
		})
	}
}

func TestPrompt_CancelOfAnotherTurn_IsSentAgain(t *testing.T) {
	s := newSite(t, sessions.Options{})
	previous := s.startTurn()
	s.cancel(previous)
	late := s.cancel(previous)
	s.report(ended(1, previous, "completed"))
	s.fail(late, because(protocol.ErrorCodeNoTurnInProgress))
	turn, prompt := s.prompt()
	s.reconnect()
	s.unseen(prompt)
	assert.Equal(t, 2, s.machine.times(prompt))
	assert.Equal(t, "running", s.turn(turn).Status)
}

func TestCancel_MachineHasNoSuchTurn_EndsIt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(requested(1, turn, "a1"))
	assert.Equal(t, []string{"record turn_end", "approval a1 expired", "turn interrupted", "session idle"},
		s.pushes(func() { s.fail(s.cancel(turn), because(protocol.ErrorCodeNoTurnInProgress)) }))
	assert.Equal(t, []string{"1 approval_requested a1", "- turn_end interrupted"}, s.stored())
	assert.True(t, s.clock().Equal(*s.turn(turn).EndedAt))

	// It comes after all.
	assert.Empty(t, s.pushes(func() { s.report(ended(2, turn, "completed")) }))
	assert.Equal(t, "interrupted", s.turn(turn).Status)
}

// The machine has carried the prompt out, and does not know the turn any more.
func TestCancel_MachineHasForgottenTheTurn_EndsIt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	s.done(prompt, `{"nativeSessionId":"n1"}`)
	assert.Equal(t, []string{"record turn_end", "turn interrupted", "session idle"},
		s.pushes(func() { s.fail(s.cancel(turn), because(protocol.ErrorCodeNoTurnInProgress)) }))
	assert.Equal(t, []string{"- turn_end interrupted"}, s.stored())
	s.said("the next one")
}

// While the machine checks the directory of a prompt, it does not know the turn yet. It
// starts it all the same, so the turn must not be over for the server.
func TestCancel_OvertakesItsPrompt_TheTurnGoesOn(t *testing.T) {
	for name, before := range map[string]func(s *site, prompt string){
		"on the same connection": func(*site, string) {},
		"after a reconnect": func(s *site, prompt string) {
			s.reconnect()
			require.NoError(s.t, s.commands.HandleState(context.Background(), s.machine.id,
				&protocol.CommandsState{Type: protocol.CommandsStateTypeCommandsState, Running: []string{prompt}}))
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			cancel := func() string {
				return testutil.Decode[protocol.CommandAccepted](t, s.Send("POST", s.path("/cancel"), "")).CommandID
			}
			prompt, _ := s.said("a secret question")
			before(s, prompt.CommandID)
			assert.Empty(t, s.pushes(func() { s.fail(cancel(), because(protocol.ErrorCodeNoTurnInProgress)) }))
			assert.Equal(t, "running", s.turn(prompt.TurnID).Status)

			s.done(prompt.CommandID, `{"nativeSessionId":"native"}`)
			s.report(track(1, prompt.TurnID), tracked(message(2, prompt.TurnID, "n1")), tracked(requested(3, prompt.TurnID, "a1")))
			assert.Equal(t, "awaiting_approval", s.turn(prompt.TurnID).Status)
			answer := testutil.Decode[protocol.CommandAccepted](t, s.reply("a1", "yes")).CommandID
			s.done(answer, `{}`)
			s.report(identified(answered(4, prompt.TurnID, "a1", "yes"), answer))
			assert.Equal(t, "answered", s.approval("a1").Status)

			s.done(cancel(), `{}`)
			s.report(tracked(ended(5, prompt.TurnID, "cancelled")))
			assert.Equal(t, "cancelled", s.turn(prompt.TurnID).Status)
			assert.Equal(t, []string{"- user_message", "2 agent_message n1", "3 approval_requested a1", "4 approval_resolved a1", "5 turn_end cancelled"}, s.stored())
			next, params := s.said("the next one")
			assert.Equal(t, 1, s.machine.times(next.CommandID))
			assert.Equal(t, ptr("native"), params.NativeSessionID)
		})
	}
}

// The same, but the connection breaks before the server knows that the cancel has found
// nothing. The machine says both at once.
func TestCancel_OvertakesItsPrompt_IsHeardOfAfterTheReconnect_TheTurnGoesOn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, prompt := s.prompt()
	cancel := s.cancel(turn)
	s.reconnect()
	failed := because(protocol.ErrorCodeNoTurnInProgress)
	assert.Empty(t, s.pushes(func() {
		require.NoError(t, s.commands.HandleState(context.Background(), s.machine.id, &protocol.CommandsState{
			Type:    protocol.CommandsStateTypeCommandsState,
			Seen:    []protocol.SeenCommand{{CommandID: cancel, OK: false, Error: &failed}},
			Running: []string{prompt},
		}))
	}))
	assert.Equal(t, "failed", s.commandStatus(cancel))
	assert.Equal(t, "running", s.turn(turn).Status)
	s.done(prompt, `{"nativeSessionId":"native"}`)
	s.report(ended(1, turn, "completed"))
	assert.Equal(t, []string{"1 turn_end completed"}, s.stored())
	s.said("the next one")
}

func TestCancel_AnyOtherOutcome_LeavesTheTurnToTheMachine(t *testing.T) {
	for name, finish := range map[string]func(s *site, cancel string){
		"done":        func(s *site, cancel string) { s.done(cancel, `{}`) },
		"failed":      func(s *site, cancel string) { s.fail(cancel, because(protocol.ErrorCodeInternal)) },
		"undelivered": func(s *site, cancel string) { s.reconnect(); s.pass(time.Minute); s.unseen(cancel) },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			cancel := s.cancel(turn)
			assert.Empty(t, s.pushes(func() { finish(s, cancel) }))
			assert.Equal(t, name, s.commandStatus(cancel))
			assert.Equal(t, "running", s.turn(turn).Status)
			assert.Empty(t, s.stored())
			s.report(ended(1, turn, "cancelled"))
			assert.Equal(t, "cancelled", s.turn(turn).Status)
		})
	}
}

func TestCancel_FailsAfterTheEnd_ChangesNothing(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	cancel := s.cancel(turn)
	s.report(ended(1, turn, "completed"))
	assert.Empty(t, s.pushes(func() { s.fail(cancel, because(protocol.ErrorCodeNoTurnInProgress)) }))
	assert.Equal(t, []string{"1 turn_end completed"}, s.stored())
}

func TestAnswer_HasNotBeenGiven_CanBeGivenAgain(t *testing.T) {
	for name, finish := range map[string]func(s *site, answer string){
		"failed":      func(s *site, answer string) { s.fail(answer, because(protocol.ErrorCodeInternal)) },
		"undelivered": func(s *site, answer string) { s.reconnect(); s.pass(time.Minute); s.unseen(answer) },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			s.report(requested(1, turn, "a1"), requested(2, turn, "a2"))
			first, other := s.answer("a1", "yes"), s.answer("a2", "yes")
			assert.Equal(t, []string{"approval a1 pending"}, s.pushes(func() { finish(s, first) }))
			assert.Equal(t, name, s.commandStatus(first))
			assert.Nil(t, s.approval("a1").AnswerCommandID)
			assert.Equal(t, other, *s.approval("a2").AnswerCommandID)
			assert.Equal(t, "awaiting_approval", s.turn(turn).Status)

			second := s.answer("a1", "no")
			assert.Empty(t, s.pushes(func() { s.done(second, `{}`) }), "the record of the machine says so")
			assert.Equal(t, "pending", s.approval("a1").Status)
			assert.Equal(t, second, *s.approval("a1").AnswerCommandID, "nobody else can answer it now")
			assert.Equal(t, []string{"approval a1 answered no"}, s.pushes(func() { s.report(answered(3, turn, "a1", "no")) }))
		})
	}
}

func TestAnswer_ApprovalIsNotPending_ChangesNothing(t *testing.T) {
	for name, settle := range map[string]func(turn string) protocol.DurableRecord{
		"answered": func(turn string) protocol.DurableRecord { return answered(2, turn, "a1", "yes") },
		"expired":  func(turn string) protocol.DurableRecord { return ended(2, turn, "completed") },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			s.report(requested(1, turn, "a1"))
			first := s.answer("a1", "yes")
			s.report(settle(turn))
			before := s.approval("a1")
			assert.Empty(t, s.pushes(func() { s.fail(first, because(protocol.ErrorCodeApprovalNotPending)) }))
			assert.Equal(t, before, s.approval("a1"))
			assert.Equal(t, name, before.Status)
		})
	}
}

func TestAnswer_HasNotArrived_IsSentAgainWhileTheApprovalIsPending(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(requested(1, turn, "a1"), requested(2, turn, "a2"))
	pending, settled := s.answer("a1", "yes"), s.answer("a2", "yes")
	s.reconnect()
	s.report(expired(3, turn, "a2"))
	assert.Empty(t, s.pushes(func() { s.unseen(pending, settled) }))
	assert.Equal(t, 2, s.machine.times(pending))
	assert.Equal(t, 1, s.machine.times(settled))
	assert.Equal(t, "undelivered", s.commandStatus(settled))
	assert.Equal(t, pending, *s.approval("a1").AnswerCommandID)
}

func TestSetOption_Done_StoresAllOptions(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.Execute(`UPDATE session SET chosen_options = '{"model":"m1","effort":"high"}'`)
	result := `{"options":` + encoded(options("m2", "", "agent")) + `}`
	assert.Equal(t, []string{"session idle"}, s.pushes(func() { s.done(s.setOption("model", "m2"), result) }))
	assert.JSONEq(t, `{"model":"m2","mode":"agent"}`, string(s.row().ChosenOptions))
	assert.JSONEq(t, encoded(options("m2", "", "agent")), string(*s.row().Options))
	assert.Empty(t, s.pushes(func() { s.done(s.setOption("model", "m2"), result) }), "nothing new")
}

func TestSetOption_Failed_ChangesNothing(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.Execute(`UPDATE session SET chosen_options = '{"model":"m1"}'`)
	before := s.row()
	assert.Empty(t, s.pushes(func() { s.fail(s.setOption("model", "m2"), because(protocol.ErrorCodeOptionInvalid)) }))
	assert.Equal(t, before, s.row())
}

func TestSetOption_HasNotArrived(t *testing.T) {
	const result = `{"options":{"model":{"current":"m3","choices":[]},"effort":null,"mode":null}}`
	for name, tt := range map[string]struct {
		later func(s *site)
		sent  int
	}{
		"nothing since":                {func(*site) {}, 2},
		"changed since":                {func(s *site) { s.done(s.setOption("model", "m3"), result) }, 1},
		"changed since, not done yet":  {func(s *site) { s.setOption("model", "m3") }, 1},
		"changed since, in vain":       {func(s *site) { s.fail(s.setOption("model", "m3"), because(protocol.ErrorCodeOptionInvalid)) }, 1},
		"another option changed since": {func(s *site) { s.setOption("effort", "low") }, 2},
		"changed since elsewhere": {func(s *site) {
			here := s.session
			s.session = s.addSession(s.machine.id)
			s.setOption("model", "m3")
			s.session = here
		}, 2},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			s.done(s.setOption("model", "m1"), result) // an earlier one does not count
			first := s.setOption("model", "m2")
			s.reconnect()
			tt.later(s)
			before := s.row()
			assert.Empty(t, s.pushes(func() { s.unseen(first) }))
			assert.Equal(t, tt.sent, s.machine.times(first))
			want := "undelivered"
			if tt.sent == 2 {
				want = "sent"
			}
			assert.Equal(t, want, s.commandStatus(first))
			assert.Equal(t, before, s.row())
		})
	}
	t.Run("both have not arrived", func(t *testing.T) {
		s := newSite(t, sessions.Options{})
		first, second := s.setOption("model", "m2"), s.setOption("model", "m3")
		s.reconnect()
		s.unseen(first, second)
		assert.Equal(t, 1, s.machine.times(first))
		assert.Equal(t, 2, s.machine.times(second))
	})
}

// tombstone stands for a session that was deleted while the machine was offline.
func (s *site) tombstone(machineID string) (sessionID string) {
	s.t.Helper()
	sessionID = ids.New()
	s.Execute(`INSERT INTO session_tombstone (session_id, machine_id, created_at) VALUES ($1, $2, now())`, sessionID, machineID)
	return sessionID
}

// closings returns the open command that closes the session, or "".
func (s *site) closing(sessionID string) string {
	s.t.Helper()
	return s.Text(`SELECT COALESCE(min(id), '') FROM command WHERE kind = 'close_session' AND finished_at IS NULL
		AND session_id IS NULL AND machine_id = $1 AND params->>'sessionId' = $2 HAVING count(*) < 2`, s.machine.id, sessionID)
}

func (s *site) clear() {
	s.t.Helper()
	require.NoError(s.t, s.sessions.ClearTombstones(context.Background(), s.machine.id))
}

func (s *site) tombstones() int {
	s.t.Helper()
	return s.Number(`SELECT count(*) FROM session_tombstone`)
}

func TestClearTombstones_ClosesEachSessionUntilItIsDone(t *testing.T) {
	s := newSite(t, sessions.Options{})
	other := ids.New()
	s.addMachine(other)
	s.tombstone(other)
	first, second := s.tombstone(s.machine.id), s.tombstone(s.machine.id)
	s.clear()
	closeFirst, closeSecond := s.closing(first), s.closing(second)
	assert.Equal(t, 1, s.machine.times(closeFirst))
	assert.Equal(t, 1, s.machine.times(closeSecond))
	assert.Equal(t, 2, s.Number(`SELECT count(*) FROM command`))

	s.clear()
	assert.Equal(t, 2, s.Number(`SELECT count(*) FROM command`), "both are still being closed")

	s.done(closeFirst, `{}`)
	s.fail(closeSecond, because(protocol.ErrorCodeInternal))
	assert.Equal(t, 2, s.tombstones(), "of the second one, and of the other machine")
	assert.Equal(t, second, s.Text(`SELECT session_id FROM session_tombstone WHERE machine_id = $1`, s.machine.id))

	s.reconnect()
	s.clear()
	closeSecond = s.closing(second)
	require.NotEmpty(t, closeSecond, "tried again")
	s.reconnect()
	s.pass(time.Minute)
	s.unseen(closeSecond)
	assert.Equal(t, "undelivered", s.commandStatus(closeSecond))
	assert.Equal(t, 2, s.tombstones())
	s.clear()
	s.done(s.closing(second), `{}`)
	assert.Equal(t, 1, s.tombstones())
	s.clear()
	assert.Equal(t, 4, s.Number(`SELECT count(*) FROM command`))
}

func TestClearTombstones_MachineIsOffline_IsLeftForTheNextConnection(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.tombstone(s.machine.id)
	s.machine.setConnected(false)
	s.clear()
	assert.Zero(t, s.Number(`SELECT count(*) FROM command`))
	assert.Equal(t, 1, s.tombstones())
	assert.Empty(t, s.log.String())
}

func TestClearTombstones_TheDatabaseFails_IsAnError(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.tombstone(s.machine.id)
	s.cut("command", `true`)
	assert.Error(t, s.sessions.ClearTombstones(context.Background(), s.machine.id))
	assert.Empty(t, s.machine.sent)
	s.heal("command")
	s.clear()
	assert.Len(t, s.machine.sent, 1)
}

func TestToolHistory_InterruptedBeforePromptOutcome(t *testing.T) {
	for _, tt := range []struct {
		code protocol.ErrorCode
		gap  bool
	}{{protocol.ErrorCodeCommandUndelivered, false}, {protocol.ErrorCodeCommandResultUnknown, true}, {"", true}} {
		t.Run(string(tt.code), func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			id, prompt := s.prompt()
			s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", id)
			s.report(tracked(ended(1, id, "interrupted")))
			require.False(t, s.turn(id).ToolIncomplete, "the prompt can still prove that it never started")
			if tt.code == "" {
				s.done(prompt, `{"nativeSessionId":"thread"}`)
			} else {
				s.fail(prompt, because(tt.code))
			}
			assert.Equal(t, tt.gap, s.turn(id).ToolIncomplete)
			assert.Equal(t, 1, s.Number("SELECT count(*) FROM record WHERE kind='turn_end'"))
		})
	}
}

func TestAnswer_ReleasedCommandCannotResumeOrReleaseItsReplacement(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tracked(requested(2, id, "card")))
	old := s.answer("card", "yes")
	s.reconnect()
	// Reconstruct two outstanding commands as after restoring an old backup.
	s.Execute("UPDATE approval SET answer_command_id=NULL")
	next := s.answer("card", "no")
	before := s.row().Revision
	s.unseen(old)
	assert.Equal(t, 1, s.machine.times(old))
	assert.Equal(t, "undelivered", s.commandStatus(old))
	assert.Equal(t, ptr(next), s.approval("card").AnswerCommandID)
	assert.Equal(t, before, s.row().Revision)
}
