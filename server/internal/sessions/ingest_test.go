//go:build integration

package sessions_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestRecords_AgentMessage_IsStoredAndShown(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	before := s.row().UpdatedAt
	s.pass(time.Minute)
	assert.Equal(t, []string{"record agent_message"}, s.pushes(func() { s.report(message(1, turn, "n1")) }))

	assert.Equal(t, []string{"1 agent_message n1"}, s.stored())
	shown := last[protocol.RecordPush](s)
	assert.Equal(t, s.session, shown.SessionID)
	assert.Equal(t, turn, shown.Record.TurnID)
	assert.Equal(t, reportedAt, shown.Record.At, "the time of the machine")
	assert.Equal(t, "n1", *shown.Record.MessageID)
	assert.JSONEq(t, `{"text":"a secret <text>"}`, string(shown.Record.Body))
	assert.Contains(t, string(shown.Record.Body), "<text>", "escaping would make long texts much longer")
	assert.Positive(t, s.Number(`SELECT body_size FROM record`))
	assert.Equal(t, "running", s.turn(turn).Status)
	assert.True(t, before.Equal(s.row().UpdatedAt), "only a prompt and the end of a turn change it")
}

func TestRecords_Notice_IsStoredAndShown(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	assert.Equal(t, []string{"record notice"}, s.pushes(func() { s.report(notice(1, turn)) }))
	assert.JSONEq(t, `{"code":"adapter_exited","message":"a secret reason"}`, string(last[protocol.RecordPush](s).Record.Body))
	assert.Equal(t, "running", s.turn(turn).Status)
}

func TestRecords_ApprovalRequested_TheTurnWaits(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	r := requested(1, turn, "a1")
	assert.Equal(t, []string{"record approval pending", "turn awaiting_approval", "session awaiting_approval"},
		s.pushes(func() { s.report(r) }))
	assert.Equal(t, "awaiting_approval", s.turn(turn).Status)

	var want map[string]any
	require.NoError(t, json.Unmarshal(r.Body, &want))
	want["state"] = map[string]any{"status": "pending"}
	encoded, err := json.Marshal(want)
	require.NoError(t, err)
	assert.JSONEq(t, string(encoded), string(last[protocol.RecordPush](s).Record.Body))
	assert.Contains(t, string(last[protocol.RecordPush](s).Record.Body), "<title>")

	assert.Equal(t, []string{"record approval pending"}, s.pushes(func() { s.report(requested(2, turn, "a2")) }),
		"the turn waits already")
}

func TestRecords_ApprovalResolved_TheTurnGoesOnOnceNoneIsLeft(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(requested(1, turn, "a1"), requested(2, turn, "a2"))
	s.pass(time.Second)

	assert.Equal(t, []string{"approval a1 answered yes"}, s.pushes(func() { s.report(answered(3, turn, "a1", "yes")) }))
	assert.Equal(t, "awaiting_approval", s.turn(turn).Status)
	assert.True(t, s.clock().Equal(*s.approval("a1").ResolvedAt))

	assert.Equal(t, []string{"approval a2 expired", "turn running", "session running"},
		s.pushes(func() { s.report(expired(4, turn, "a2")) }))
	assert.Equal(t, "running", s.turn(turn).Status)
	assert.Nil(t, s.approval("a2").OptionID)
	assert.Equal(t, []string{"1 approval_requested a1", "2 approval_requested a2", "3 approval_resolved a1", "4 approval_resolved a2"}, s.stored())
}

// The number of the approval counts, not the turn that the record names.
func TestRecords_ApprovalResolvedUnderAnotherTurn_ItsOwnTurnGoesOn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	previous := s.startTurn()
	s.report(ended(1, previous, "completed"))
	turn := s.startTurn()
	s.report(requested(2, turn, "a1"))
	assert.Equal(t, []string{"approval a1 answered yes", "turn running", "session running"},
		s.pushes(func() { s.report(answered(3, previous, "a1", "yes")) }))
	assert.Equal(t, "completed", s.turn(previous).Status)
	assert.Equal(t, "running", s.turn(turn).Status)
}

func TestRecords_TurnEnd_EndsItAndWhatIsLeftOfIt(t *testing.T) {
	for _, reason := range []protocol.TurnEndReason{"completed", "cancelled", "failed", "interrupted"} {
		t.Run(string(reason), func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			s.report(requested(1, turn, "a1"), requested(2, turn, "a2"), requested(3, turn, "a3"), answered(4, turn, "a2", "no"))
			s.pass(time.Minute)
			assert.Equal(t, []string{"record turn_end", "approval a1 expired", "approval a3 expired", "turn " + string(reason), "session idle"},
				s.pushes(func() { s.report(ended(5, turn, reason)) }))

			row := s.turn(turn)
			assert.Equal(t, string(reason), row.Status)
			assert.True(t, s.clock().Equal(*row.EndedAt), "the time of the server")
			assert.True(t, s.clock().Equal(s.row().UpdatedAt))
			assert.JSONEq(t, `{"inputTokens":10,"outputTokens":20,"totalTokens":30}`, string(*row.Usage))
			assert.Equal(t, "answered", s.approval("a2").Status)
			pushed := last[protocol.TurnPush](s).Turn
			assert.Equal(t, &usage, pushed.Usage)
			assert.Equal(t, protocol.FormatTime(s.clock()), *pushed.EndedAt)
			assert.Equal(t, 1, pushed.Index)
			assert.Equal(t, protocol.Timestamp(protocol.FormatTime(s.clock())), last[protocol.SessionPush](s).Session.UpdatedAt)
		})
	}
}

// The definition calls 1e100 an integer, but not the hundred zeros that the
// database makes of it. The recorder refuses a push with those.
func TestRecords_TurnEndWithNumbersThatDoNotFit_IsStoredWithoutThem(t *testing.T) {
	const counts = `{"inputTokens":10,"outputTokens":20,"totalTokens":30}`
	for name, tt := range map[string]struct {
		body, want string
		hasUsage   bool
	}{
		"no numbers":           {`{"reason":"completed"}`, `{"reason":"completed"}`, false},
		"a duration too large": {`{"reason":"completed","durationMs":1e100,"usage":` + counts + `}`, `{"reason":"completed","usage":` + counts + `}`, true},
		"a count too large": {`{"reason":"completed","message":"a secret","durationMs":5,"usage":{"inputTokens":1,"outputTokens":2,"totalTokens":1e400}}`,
			`{"reason":"completed","message":"a secret","durationMs":5}`, false},
		"one more than fits": {`{"reason":"completed","durationMs":9223372036854775808}`, `{"reason":"completed"}`, false},
		"written otherwise": {`{"reason":"completed","durationMs":1e30,"usage":{"inputTokens":1.0,"outputTokens":2,"totalTokens":3}}`,
			`{"reason":"completed"}`, false},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			s.report(protocol.DurableRecord{Seq: 1, TurnID: turn, At: reportedAt, Kind: "turn_end", Body: json.RawMessage(tt.body)})
			assert.JSONEq(t, tt.want, s.Text(`SELECT body::text FROM record`))
			assert.JSONEq(t, tt.want, string(last[protocol.RecordPush](s).Record.Body))
			assert.Equal(t, "completed", s.turn(turn).Status)
			assert.Equal(t, tt.hasUsage, s.turn(turn).Usage != nil)
			assert.Equal(t, tt.hasUsage, last[protocol.TurnPush](s).Turn.Usage != nil)
		})
	}
}

// Texts come out as they went in, apart from what no database or no encoding has.
func TestRecords_TextWithRareCharacters_IsShown(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	const text, want = `"\u0000\ud800\u2028\u0001\ufffe\"\\<\ud83d\ude00"`, "\ufffd\u2028\u0001\ufffe\"\\<\U0001f600"
	r := message(1, turn, "n1")
	r.Body = json.RawMessage(`{"text":` + text + `}`)
	// 清理仅用于正文，身份字段不能经过有损清理。
	s.report(r)
	shown := last[protocol.RecordPush](s).Record
	var body protocol.AgentMessageBody
	require.NoError(t, json.Unmarshal(shown.Body, &body))
	assert.Equal(t, want, body.Text)
	assert.Equal(t, "n1", *shown.MessageID)
}

func TestRecords_AfterTheEndOfTheTurn_AreStoredAndChangeNothing(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(ended(1, turn, "completed"))
	assert.Equal(t, []string{"record agent_message", "record notice", "record approval expired"},
		s.pushes(func() { s.report(message(2, turn, "n1"), notice(3, turn), requested(4, turn, "a1")) }))
	assert.Equal(t, "completed", s.turn(turn).Status)
	assert.True(t, s.clock().Equal(*s.approval("a1").ResolvedAt))
	assert.Empty(t, s.pushes(func() { s.report(answered(5, turn, "a1", "yes")) }))
	assert.Equal(t, "expired", s.approval("a1").Status)
}

// All in one message: every object is pushed once, as it is in the end.
func TestRecords_AWholeTurnAtOnce_KeepsTheOrderOfTheMachine(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	assert.Equal(t, []string{"record agent_message", "record approval answered", "record approval expired", "record agent_message",
		"record turn_end", "turn completed", "session idle"},
		s.pushes(func() {
			s.report(message(1, turn, "z"), requested(2, turn, "a1"), answered(3, turn, "a1", "yes"),
				requested(4, turn, "a2"), message(5, turn, "b"), ended(6, turn, "completed"))
		}))
	assert.Equal(t, []string{"1 agent_message z", "2 approval_requested a1", "3 approval_resolved a1",
		"4 approval_requested a2", "5 agent_message b", "6 turn_end completed"}, s.stored())
}

func TestRecords_Twice_AreStoredOnceAndConfirmedTwice(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	batch := []protocol.DurableRecord{message(1, turn, "n1"), requested(2, turn, "a1"), answered(3, turn, "a1", "yes"),
		notice(4, turn), ended(5, turn, "completed")}
	s.report(batch...)
	stored, row := s.stored(), s.turn(turn)
	require.Len(t, stored, len(batch))

	s.reconnect()
	s.pass(time.Minute)
	assert.Empty(t, s.pushes(func() { s.report(batch...) }))
	assert.Equal(t, stored, s.stored())
	assert.Equal(t, row, s.turn(turn))
	for _, level := range []string{"WARN", "ERROR"} {
		assert.NotContains(t, s.log.String(), level, "it is nothing unusual")
	}
}

func TestRecords_OldAndNewTogether_OnlyTheNewAreStored(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(message(1, turn, "n1"), message(2, turn, "n2"))
	assert.Equal(t, []string{"record agent_message", "record agent_message"}, s.pushes(func() {
		s.report(message(1, turn, "n1"), message(2, turn, "n2"), message(3, turn, "n3"), message(4, turn, "n4"))
	}))
	assert.Equal(t, []string{"1 agent_message n1", "2 agent_message n2", "3 agent_message n3", "4 agent_message n4"}, s.stored())
	assert.NotContains(t, s.log.String(), `"level":"WARN"`)
}

func TestRecords_VerifiedPrefixIsOneVisibleGap(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(message(1, turn, "first"))
	prefix := 1 << 40
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{notice(prefix+1, turn)}}
	for range 2 {
		answer, err := s.sessions.Records(t.Context(), s.machine.id, batch)
		require.NoError(t, err)
		assert.Equal(t, prefix+1, answer.(*protocol.RecordsAck).AckedSeq)
	}
	assert.Equal(t, 1, strings.Count(s.log.String(), "there is a gap"))
	assert.Equal(t, prefix+1, s.lastSeq())
	assert.True(t, s.turn(turn).ToolIncomplete)
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM record_receipt"))
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM record WHERE kind='notice' AND seq IS NULL"))
	s.report(message(1, turn, "first"), notice(prefix+2, turn))
	assert.Equal(t, prefix+2, s.lastSeq())
	_, err := s.records(s.machine.id, s.session, notice(2, turn))
	assert.ErrorIs(t, err, sessions.ErrRecordConflict, "a restored gap is not a receipt")
}

func TestRecords_ConfirmedPrefixCannotCoverConflict(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(notice(1, turn), notice(2, turn))
	s.Execute("UPDATE session SET last_seq=1")
	for _, prefix := range []int{0, 1, 2, 3, 4} {
		answer, err := s.sessions.Records(t.Context(), s.machine.id, &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{notice(4, turn)}})
		assert.Nil(t, answer)
		assert.ErrorIs(t, err, sessions.ErrRecordConflict)
		assert.Equal(t, 1, s.lastSeq())
		assert.False(t, s.turn(turn).ToolIncomplete)
	}
}

func TestRecords_OrphanCorrectionDoesNotStartTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := ids.New()
	link := identified(record(1, turn, "approval_link", protocol.ApprovalLinkBody{ApprovalID: "a", CallKey: "k"}), "link")
	_, err := s.records(s.machine.id, s.session, link)
	require.ErrorIs(t, err, sessions.ErrRecordConflict)
	assert.Zero(t, s.Number("SELECT count(*) FROM turn"))
	prefix := 3
	link.Seq = 4
	answer, err := s.sessions.Records(t.Context(), s.machine.id, &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{link}})
	require.NoError(t, err)
	require.Equal(t, []protocol.RecordRejection{{Seq: 4, Reason: "invalid_record"}}, answer.(*protocol.RecordsAck).Rejected)
	assert.Equal(t, "interrupted", s.turn(turn).Status)
	assert.True(t, s.turn(turn).ToolIncomplete)
	assert.Equal(t, []string{"- notice storage_error"}, s.stored())
}

func TestRecords_WrongOwnerOrChangedNativeObjectStopsAck(t *testing.T) {
	s := newSite(t, sessions.Options{})
	other := s.addSession(s.machine.id)
	elsewhere := ids.New()
	s.Execute(`INSERT INTO turn (id, session_id, number, status, started_at) VALUES ($1, $2, 1, 'running', now())`, elsewhere, other)
	turn := s.startTurn()
	s.report(message(1, turn, "m"), requested(2, turn, "a"))
	changed := message(3, turn, "m")
	changed.Body = json.RawMessage(`{"text":"different"}`)
	altered := requested(3, turn, "a")
	altered.Body = json.RawMessage(strings.Replace(string(altered.Body), "allow_once", "reject_once", 1))
	for _, r := range []protocol.DurableRecord{message(3, elsewhere, "m"), ended(3, elsewhere, "completed"), message(3, "invalid", "m"), changed, altered} {
		_, err := s.records(s.machine.id, s.session, r)
		assert.ErrorIs(t, err, sessions.ErrRecordConflict)
		assert.Equal(t, 2, s.lastSeq())
	}
	s.report(message(3, turn, "m"), requested(4, turn, "a"))
	assert.Equal(t, 2, len(s.stored()))
}

func TestRecords_OneMiBTextBudgetIsTheEncodedString(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	a := identified(message(1, turn, "a"), "one")
	b := identified(message(2, turn, "b"), "two")
	text := strings.Repeat("x", (1<<20)-8) + "\u2028\u2029"
	a.Body = json.RawMessage(`{"text":"` + text + `"}`)
	b.Body = json.RawMessage(`{"text":"` + text + `x"}`)
	s.rejected([]protocol.RecordRejection{{Seq: 2, Reason: "record_too_large"}}, a, b)
	assert.Equal(t, []string{"1 agent_message a", "- notice storage_error"}, s.stored())
}

func TestRecords_OneThatTheDatabaseRefuses_CostsOnlyItself(t *testing.T) {
	for name, tt := range map[string]struct {
		table, condition string
		skipped          int // the seq
	}{
		"a message":                    {"record", `NEW.seq = 2`, 2},
		"the approval of a request":    {"approval", `NEW.approval_id = 'a1'`, 3},
		"the turn that a request sets": {"turn", `NEW.status = 'awaiting_approval'`, 3},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			s.pass(time.Second)
			s.refuse(tt.table, tt.condition)
			batch := []protocol.DurableRecord{message(1, turn, "n1"), message(2, turn, "n2"), requested(3, turn, "a1"),
				message(4, turn, "n4"), ended(5, turn, "completed")}
			reason := protocol.RecordRejectionReasonInvalidRecord
			if tt.skipped == 3 {
				reason = protocol.RecordRejectionReasonApprovalUnavailable
			}
			s.rejected([]protocol.RecordRejection{{Seq: tt.skipped, Reason: reason}}, batch...)
			want := []string{"1 agent_message n1", "2 agent_message n2", "3 approval_requested a1", "4 agent_message n4", "5 turn_end completed"}
			want[tt.skipped-1] = "- notice storage_error"
			assert.Equal(t, want, s.stored())

			// The missing item is visible and was not a sequence jump.
			assert.Contains(t, s.log.String(), fmt.Sprintf(`"seq":%d,"kind":%q,"error":"`, tt.skipped, batch[tt.skipped-1].Kind))
			assert.Contains(t, s.log.String(), "SQLSTATE 22000")
			assert.NotContains(t, s.log.String(), "gap")
			s.heal(tt.table)
			s.report(message(6, turn, "n6"))
			assert.Equal(t, append(want, "6 agent_message n6"), s.stored())
		})
	}
}

// Wherever it happens, nothing is left of the message, nor has anybody been told.
func TestRecords_TheDatabaseBreaksOff_IsNotConfirmedAndCanComeAgain(t *testing.T) {
	for name, tt := range map[string]struct{ table, condition string }{
		"at a record":     {"record", `NEW.seq = 2`},
		"at an approval":  {"approval", `true`},
		"at the turn":     {"turn", `NEW.status = 'awaiting_approval'`},
		"at the turn_end": {"turn", `NEW.ended_at IS NOT NULL`},
		"at the session":  {"session", `NEW.last_seq = OLD.last_seq`},
		"at the last":     {"session", `NEW.last_seq > OLD.last_seq`},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			batch := []protocol.DurableRecord{message(1, turn, "n1"), message(2, turn, "n2"), requested(3, turn, "a1"),
				answered(4, turn, "a1", "yes"), requested(5, turn, "a2"), ended(6, turn, "completed")}
			s.cut(tt.table, tt.condition)
			assert.Empty(t, s.pushes(func() {
				_, err := s.records(s.machine.id, s.session, batch...)
				require.Error(t, err)
				assert.False(t, store.IsContentError(err))
			}))
			assert.Empty(t, s.stored())
			assert.Zero(t, s.lastSeq())
			assert.Equal(t, "running", s.turn(turn).Status)

			s.heal(tt.table)
			s.report(batch...)
			assert.Len(t, s.stored(), len(batch))
			assert.Equal(t, "completed", s.turn(turn).Status)
			assert.Equal(t, 2, s.Number(`SELECT count(*) FROM approval`))
		})
	}
}

// Those that are stored one by one stay stored when the database breaks off.
func TestRecords_TheDatabaseBreaksOffWhileTheyAreStoredOneByOne_EachIsStoredOnce(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	batch := []protocol.DurableRecord{message(1, turn, "n1"), message(2, turn, "n2"), message(3, turn, "n3"), message(4, turn, "n4")}
	// The first attempt fails at 2, before it gets to 3.
	s.fault("record", `NEW.seq IN (2, 3)`,
		`IF NEW.seq = 2 THEN RAISE EXCEPTION 'refused' USING ERRCODE = '22000'; ELSE PERFORM pg_terminate_backend(pg_backend_pid()); END IF`)
	_, err := s.records(s.machine.id, s.session, batch...)
	require.Error(t, err)
	assert.Equal(t, []string{"1 agent_message n1", "- notice storage_error"}, s.stored())
	s.heal("record")
	s.rejected([]protocol.RecordRejection{{Seq: 2, Reason: "invalid_record"}}, batch...)
	assert.Equal(t, []string{"1 agent_message n1", "- notice storage_error", "3 agent_message n3", "4 agent_message n4"}, s.stored())
}

func TestRecords_OfATurnThatIsUnknown_AddThatTurn(t *testing.T) {
	t.Run("the session is idle", func(t *testing.T) {
		s := newSite(t, sessions.Options{})
		s.report(ended(1, s.startTurn(), "completed"))
		turn := ids.New()
		s.pass(time.Minute)
		assert.Equal(t, []string{"record agent_message", "turn running", "session running"},
			s.pushes(func() { s.report(message(2, turn, "n1")) }))
		row := s.turn(turn)
		assert.Equal(t, "running", row.Status)
		assert.EqualValues(t, 2, row.Number)
		assert.True(t, s.clock().Equal(row.StartedAt), "the time of the server")
		assert.Nil(t, row.EndedAt)
		assert.Equal(t, []string{"record approval pending", "turn awaiting_approval", "session awaiting_approval"},
			s.pushes(func() { s.report(requested(3, turn, "a1")) }))
		s.report(ended(4, turn, "completed"))
		assert.Equal(t, "completed", s.turn(turn).Status)
	})
	t.Run("another turn is in progress", func(t *testing.T) {
		s := newSite(t, sessions.Options{})
		current, turn := s.startTurn(), ids.New()
		assert.Equal(t, []string{"record agent_message", "record approval expired", "turn interrupted"},
			s.pushes(func() { s.report(message(1, turn, "n1"), requested(2, turn, "a1")) }))
		row := s.turn(turn)
		assert.Equal(t, "interrupted", row.Status)
		assert.EqualValues(t, 2, row.Number)
		assert.True(t, s.clock().Equal(*row.EndedAt))

		s.pass(time.Minute)
		assert.Equal(t, []string{"record turn_end", "turn completed", "session running"},
			s.pushes(func() { s.report(ended(3, turn, "completed")) }))
		assert.True(t, s.clock().Equal(*s.turn(turn).EndedAt))
		assert.NotNil(t, s.turn(turn).Usage)
		assert.Empty(t, s.pushes(func() { s.report(ended(4, turn, "failed")) }))
		assert.Equal(t, "completed", s.turn(turn).Status)
		assert.Equal(t, "running", s.turn(current).Status)
	})
	t.Run("several at once", func(t *testing.T) {
		s := newSite(t, sessions.Options{})
		first, second := ids.New(), ids.New()
		s.report(message(1, first, "n1"), ended(2, first, "completed"), message(3, second, "n2"))
		assert.EqualValues(t, 1, s.turn(first).Number)
		assert.EqualValues(t, 2, s.turn(second).Number)
		assert.Equal(t, "completed", s.turn(first).Status)
		assert.Equal(t, "running", s.turn(second).Status)
		assert.Equal(t, []string{"record approval pending", "record agent_message", "turn awaiting_approval", "turn interrupted",
			"session awaiting_approval"},
			s.pushes(func() { s.report(requested(4, second, "a1"), message(5, ids.New(), "n3")) }))
	})
}

func TestRecords_OfASessionThatTheMachineDoesNotHave_AreRefused(t *testing.T) {
	s := newSite(t, sessions.Options{})
	other := ids.New()
	s.addMachine(other)
	foreign, unknown, turn := s.addSession(other), ids.New(), ids.New()
	for _, id := range []string{foreign, unknown, "no id", "\t" + strings.Repeat("x", 5000)} {
		answer, err := s.records(s.machine.id, id, message(1, turn, "n1"))
		require.NoError(t, err)
		assert.Equal(t, &protocol.SessionGone{Type: protocol.SessionGoneTypeSessionGone, SessionID: id}, answer)
	}
	assert.Zero(t, s.Number(`SELECT (SELECT count(*) FROM record) + (SELECT count(*) FROM turn)`))
	assert.Empty(t, s.recorder.Events())
}

func TestRecords_SessionIsDeletedMeanwhile_IsGone(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	type result struct {
		answer protocol.CenterToEdge
		err    error
	}
	reported := make(chan result, 1)
	s.inSession(func(ctx context.Context, tx *store.Tx) error {
		go func() {
			answer, err := s.sessions.Records(t.Context(), s.machine.id, &protocol.Records{
				Type: protocol.RecordsTypeRecords, SessionID: s.session, Records: []protocol.DurableRecord{message(1, turn, "n1")},
			})
			reported <- result{answer, err}
		}()
		testutil.MustWait(t, reported)
		_, err := tx.DeleteSession(ctx, s.session)
		return err
	})
	got := testutil.Receive(t, "the answer", reported)
	require.NoError(t, got.err)
	assert.IsType(t, &protocol.SessionGone{}, got.answer)
}

func TestRecords_TimeThatDoesNotExist_IsReplacedByTheOneOfTheServer(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	for i, at := range []string{"2026-02-30T00:00:00.000Z", "2026-13-01T00:00:00.000Z", "9999-99-99T99:99:99.999Z", "0000-00-00T00:00:00.000Z"} {
		r := notice(i+1, turn)
		r.At = at
		s.report(r)
		assert.Equal(t, protocol.FormatTime(s.clock()), last[protocol.RecordPush](s).Record.At, at)
	}
	for i, at := range []string{"0000-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z", "2028-02-29T00:00:00.001Z"} {
		r := notice(i+5, turn)
		r.At = at
		s.report(r)
		assert.Equal(t, at, last[protocol.RecordPush](s).Record.At)
	}
	assert.Len(t, s.stored(), 7)
}

func TestRecords_IDsOfAnyLength_AreToldApart(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	long := ""
	for len(long) < 5000 { // cannot be compressed
		long += ids.New()
	}
	long = long[:5000]
	s.report(message(1, turn, long), message(2, turn, long+"x"), message(3, turn, long))
	assert.Equal(t, 2, s.Number(`SELECT count(*) FROM record`))
	assert.Equal(t, long+"x", *last[protocol.RecordPush](s).Record.MessageID)
	s.report(requested(4, turn, long), requested(5, turn, long+"x"), requested(6, turn, long), answered(7, turn, long+"x", "yes"))
	assert.Equal(t, "pending", s.approval(long).Status)
	assert.Equal(t, "answered", s.approval(long+"x").Status)
}

// The machine must be able to go on, even if somebody holds the session for ever.
func TestRecords_TheLimitIsReached_IsNotConfirmed(t *testing.T) {
	for name, hold := range map[string]string{
		"waiting for the session": `SELECT FROM session FOR UPDATE`,
		"while storing":           `LOCK TABLE record IN EXCLUSIVE MODE`,
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{Timeout: 100 * time.Millisecond})
			turn := s.startTurn()
			holder, err := s.pool.Begin(t.Context())
			require.NoError(t, err)
			_, err = holder.Exec(t.Context(), hold)
			require.NoError(t, err)
			_, err = s.records(s.machine.id, s.session, message(1, turn, "n1"))
			require.ErrorIs(t, err, context.DeadlineExceeded)
			require.NoError(t, holder.Rollback(t.Context()))
			assert.Empty(t, s.stored())
			assert.Empty(t, s.recorder.Events())
		})
	}
	t.Run("another writer has it", func(t *testing.T) {
		s := newSite(t, sessions.Options{Timeout: 100 * time.Millisecond})
		s.inSession(func(context.Context, *store.Tx) error {
			_, err := s.records(s.machine.id, s.session, message(1, ids.New(), "n1"))
			assert.ErrorIs(t, err, context.DeadlineExceeded)
			return nil
		})
	})
}

// deadlines notes until when each record has to be stored.
type deadlines struct{ of []time.Time }

func (d *deadlines) TraceQueryStart(ctx context.Context, _ *pgx.Conn, q pgx.TraceQueryStartData) context.Context {
	if strings.Contains(q.SQL, "INSERT INTO record (") {
		deadline, _ := ctx.Deadline()
		d.of = append(d.of, deadline)
	}
	return ctx
}

func (d *deadlines) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// With one limit for the whole message, a long one could fail for ever once the
// database refuses one of its records, as each of the others takes a transaction.
func TestRecords_StoredOneByOne_EachHasTheFullLimit(t *testing.T) {
	pool, seen := testutil.NewDB(t), &deadlines{}
	config := pool.Config()
	config.ConnConfig.Tracer = seen
	traced, err := pgxpool.NewWithConfig(t.Context(), config)
	require.NoError(t, err)
	t.Cleanup(traced.Close)
	s := newSiteOn(t, pool, traced, sessions.Options{})
	turn := s.startTurn()
	s.refuse("record", `NEW.seq = 1`)
	s.rejected([]protocol.RecordRejection{{Seq: 1, Reason: "invalid_record"}}, notice(1, turn), notice(2, turn), notice(3, turn), notice(4, turn))
	require.Len(t, s.stored(), 4)

	require.Len(t, seen.of, 6, "the first attempt, one for each record, and a separate gap")
	for i := 1; i < len(seen.of); i++ {
		assert.True(t, seen.of[i].After(seen.of[i-1]), "the limit starts anew for each: %v", seen.of)
	}
}

// The machine keeps what is not confirmed, and reports it again.
func TestRecords_NobodyKnowsWhetherTheyAreStored_AreNotConfirmed(t *testing.T) {
	for name, carriedOut := range map[string]bool{"they are": true, "they are not": false} {
		t.Run(name, func(t *testing.T) {
			var line testutil.Line
			pool := testutil.NewDB(t)
			s := newSiteOn(t, pool, line.Pool(t, pool, 2), sessions.Options{})
			s.store.SetEndTimeout(100 * time.Millisecond)
			turn := s.startTurn()

			line.BreakAtCommit(carriedOut, true)
			_, err := s.records(s.machine.id, s.session, message(1, turn, "n1"), message(2, turn, "n2"))
			require.ErrorIs(t, err, store.ErrOutcomeUnknown) // and there is no answer then
			line.Repair()
			s.report(message(1, turn, "n1"), message(2, turn, "n2"))
			assert.Len(t, s.stored(), 2)
		})
	}
}

// Whoever holds a connection must not wait for another one.
func TestSessions_OneConnectionToTheDatabase_IsEnough(t *testing.T) {
	pool := testutil.NewDB(t)
	config := pool.Config()
	config.MaxConns = 1
	single, err := pgxpool.NewWithConfig(t.Context(), config)
	require.NoError(t, err)
	t.Cleanup(single.Close)
	s := newSiteOn(t, pool, single, sessions.Options{})

	turn, prompt := s.prompt()
	s.done(prompt, `{"nativeSessionId":"n"}`)
	s.refuse("record", `NEW.seq = 2`)
	s.rejected([]protocol.RecordRejection{{Seq: 2, Reason: "invalid_record"}}, message(1, turn, "n1"), message(2, turn, "n2"), requested(3, turn, "a1"))
	s.fail(s.answer("a1", "yes"), because(protocol.ErrorCodeApprovalNotPending))
	s.fail(s.cancel(turn), because(protocol.ErrorCodeNoTurnInProgress))
	title := "a secret title"
	require.NoError(t, s.info(protocol.SessionInfo{SessionID: s.session, Title: &title}))
	s.Execute(`INSERT INTO session_tombstone (session_id, machine_id, created_at) VALUES ($1, $2, now())`, ids.New(), s.machine.id)
	require.NoError(t, s.sessions.ClearTombstones(t.Context(), s.machine.id))
	assert.Equal(t, "interrupted", s.turn(turn).Status)
}

// The end of a turn, reported and concluded at the same time, is one end.
func TestSessions_EverythingAtOnce_EndsEachTurnOnce(t *testing.T) {
	s := newSite(t, sessions.Options{})
	const rounds = 30
	for round := range rounds {
		turn, prompt := s.prompt()
		seq := 3 * round
		s.report(requested(seq+1, turn, fmt.Sprint("a", round)))
		cancel, answer := s.cancel(turn), s.answer(fmt.Sprint("a", round), "yes")
		title := fmt.Sprint("a secret title ", round)
		all := []func() error{
			func() error {
				_, err := s.sessions.Records(context.Background(), s.machine.id, &protocol.Records{
					SessionID: s.session, Records: []protocol.DurableRecord{message(seq+2, turn, fmt.Sprint("n", round)), ended(seq+3, turn, "cancelled")},
				})
				return err
			},
			func() error { return s.result(cancel, because(protocol.ErrorCodeNoTurnInProgress)) },
			func() error { return s.result(prompt, because(protocol.ErrorCodeAdapterExited)) },
			func() error { return s.result(answer, because(protocol.ErrorCodeApprovalNotPending)) },
			func() error { return s.info(protocol.SessionInfo{SessionID: s.session, Title: &title}) },
		}
		results := make(chan error, len(all))
		for _, fn := range all {
			go func() { results <- fn() }()
		}
		for range all {
			require.NoError(t, testutil.Receive(t, "a report", results))
		}
		assert.Equal(t, 1, s.Number(`SELECT count(*) FROM record WHERE turn_id = $1 AND kind = 'turn_end'`, turn))
	}
	// The pages were told in the order of the ids.
	previous := int64(0)
	for _, event := range s.recorder.Events() {
		if m, ok := event.Message.(protocol.RecordPush); ok {
			require.Greater(t, m.Record.ID, previous)
			previous = m.Record.ID
		}
	}
	assert.Equal(t, rounds, s.Number(`SELECT count(*) FROM turn WHERE ended_at IS NOT NULL`))
}

func (s *site) result(commandID string, detail protocol.ErrorDetail) error {
	return s.commands.HandleResult(context.Background(), s.machine.id,
		&protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: commandID, Error: &detail})
}

func identified(r protocol.DurableRecord, id string) protocol.DurableRecord {
	r.EventID = &id
	return r
}

func (s *site) rejected(expected []protocol.RecordRejection, records ...protocol.DurableRecord) {
	s.t.Helper()
	answer, err := s.records(s.machine.id, s.session, records...)
	require.NoError(s.t, err)
	require.Equal(s.t, &protocol.RecordsAck{Type: "records_ack", SessionID: s.session, AckedSeq: records[len(records)-1].Seq, Rejected: expected}, answer)
}

func TestRecords_RejectionSurvivesReconnect(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(identified(message(1, turn, "m"), "e1"))
	s.refuse("approval", "true")
	batch := []protocol.DurableRecord{identified(requested(2, turn, "a"), "e2"), identified(notice(3, turn), "e3")}
	expected := []protocol.RecordRejection{{Seq: 2, Reason: "approval_unavailable"}}
	s.rejected(expected, batch...)
	s.heal("approval")
	s.reconnect()
	assert.Empty(t, s.pushes(func() { s.rejected(expected, batch...) }))
	assert.True(t, s.turn(turn).ToolIncomplete)
	assert.Equal(t, []string{"1 agent_message m", "- notice storage_error", "3 notice adapter_exited"}, s.stored())
	assert.Equal(t, 3, s.lastSeq())
	assert.Equal(t, 3, s.Number("SELECT count(*) FROM record_receipt"))
	assert.Zero(t, s.Number("SELECT count(*) FROM approval"))
	broken := batch[0]
	broken.Body = requested(2, turn, "different").Body
	_, err := s.records(s.machine.id, s.session, broken)
	assert.Error(t, err)
	s.rejected(expected, batch...)
}

func TestRecords_ConflictStopsAck(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	good := identified(message(1, turn, "m"), "event")
	s.report(good)
	for field, change := range map[string]func(*protocol.DurableRecord){
		"turn":                               func(r *protocol.DurableRecord) { r.TurnID = ids.New() },
		"kind":                               func(r *protocol.DurableRecord) { *r = identified(notice(1, turn), "event") },
		"event":                              func(r *protocol.DurableRecord) { *r = identified(*r, "different") },
		"missing event":                      func(r *protocol.DurableRecord) { r.EventID = nil },
		"native":                             func(r *protocol.DurableRecord) { *r = identified(message(1, turn, "different"), "event") },
		"time":                               func(r *protocol.DurableRecord) { r.At = "2026-01-01T01:02:03.001Z" },
		"text":                               func(r *protocol.DurableRecord) { r.Body = json.RawMessage(`{"text":"other"}`) },
		"another sequence with reused event": func(r *protocol.DurableRecord) { r.Seq = 2; r.Body = json.RawMessage(`{"text":"other"}`) },
	} {
		t.Run(field, func(t *testing.T) {
			r := good
			change(&r)
			_, err := s.records(s.machine.id, s.session, r, notice(r.Seq+1, turn))
			assert.Error(t, err)
			assert.Equal(t, 1, s.lastSeq())
			assert.Equal(t, 1, s.Number("SELECT count(*) FROM record_receipt"))
			assert.Equal(t, []string{"1 agent_message m"}, s.stored())
		})
	}
	s.report(good)
	again := good
	again.Seq = 2
	s.report(again, notice(3, turn))
	s.report(again)
	assert.Equal(t, []string{"1 agent_message m", "3 notice adapter_exited"}, s.stored())
	assert.Equal(t, 3, s.Number("SELECT count(*) FROM record_receipt"))
}

func TestRecords_MigratedLegacyChecksStoredBody(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	card := requested(2, turn, "a")
	s.report(message(1, turn, "m"), card)
	s.Execute("DELETE FROM record_receipt")
	for _, r := range []protocol.DurableRecord{requested(2, turn, "b"), identified(card, "event"), message(1, turn, "other")} {
		_, err := s.records(s.machine.id, s.session, r)
		assert.Error(t, err)
	}
	s.report(card)
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM record_receipt"))
	s.Execute("UPDATE session SET last_seq=3")
	_, err := s.records(s.machine.id, s.session, notice(3, turn))
	assert.Error(t, err, "an unknown legacy outcome is not an acknowledgement")
}

func TestRecords_StopsOnNonIncreasingOrUnprovenGap(t *testing.T) {
	for _, seqs := range [][]int{{1, 1}, {1, 3}, {3}, {1, 2, 1}, {2, 1}} {
		s := newSite(t, sessions.Options{})
		turn := s.startTurn()
		var batch []protocol.DurableRecord
		for _, seq := range seqs {
			batch = append(batch, notice(seq, turn))
		}
		_, err := s.records(s.machine.id, s.session, batch...)
		assert.Error(t, err)
		assert.Zero(t, s.lastSeq())
		assert.Empty(t, s.stored())
	}
}

func TestRecords_RefusalOfCriticalRecordStopsTheBatch(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.refuse("record", `NEW.kind='turn_end'`)
	_, err := s.records(s.machine.id, s.session, ended(1, turn, "completed"), notice(2, turn))
	assert.Error(t, err)
	assert.Zero(t, s.lastSeq())
	assert.Empty(t, s.stored())
	assert.False(t, s.turn(turn).ToolIncomplete)
	s.heal("record")
	s.report(ended(1, turn, "completed"))
}

func TestRecords_ReceiptWriteRefusedNeverBecomesRejection(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.refuse("record_receipt", "true")
	_, err := s.records(s.machine.id, s.session, notice(1, turn))
	assert.Error(t, err)
	assert.Zero(t, s.lastSeq())
	assert.Empty(t, s.stored())
	s.heal("record_receipt")
	s.report(notice(1, turn))
}

func TestRecords_ExpiredAfterAnsweredIsAlreadyHandled(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(requested(1, turn, "a"), answered(2, turn, "a", "yes"))
	s.report(expired(3, turn, "a"))
	assert.Equal(t, 2, len(s.stored()))
	assert.False(t, s.turn(turn).ToolIncomplete)
	assert.Equal(t, "answered", s.approval("a").Status)
	assert.Equal(t, 3, s.lastSeq())
}

func TestRecords_UnknownResolutionHasNoPhantomActiveTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := ids.New()
	s.rejected([]protocol.RecordRejection{{Seq: 1, Reason: "invalid_record"}}, expired(1, id, "a"))
	assert.Equal(t, "interrupted", s.turn(id).Status)
	assert.NotNil(t, s.turn(id).EndedAt)
}

func TestRecords_OrphanScopeCannotBeRejected(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := ids.New()
	prefix := 4
	scope := identified(record(5, turn, "tool_scope", protocol.ToolScopeBody{ScopeID: "scope", ThreadID: "thread", TurnIDs: []protocol.ToolIdentifier{"native"}}), "event")
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{scope, notice(6, turn)}}
	for range 2 {
		answer, err := s.sessions.Records(t.Context(), s.machine.id, batch)
		require.Nil(t, answer)
		require.ErrorIs(t, err, sessions.ErrRecordConflict)
		assert.Zero(t, s.lastSeq())
		assert.Zero(t, s.Number("SELECT count(*) FROM record_receipt"))
		require.Equal(t, []string{"- notice storage_error"}, s.stored())
		assert.Equal(t, "interrupted", s.turn(turn).Status)
	}
}

func TestRecords_ConstraintFailureCannotBecomeRejection(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.fault("record", "NEW.seq=1", `RAISE EXCEPTION 'invalid constraint' USING ERRCODE = '23514'`)
	_, err := s.records(s.machine.id, s.session, notice(1, turn), notice(2, turn))
	require.Error(t, err)
	assert.Zero(t, s.lastSeq())
	assert.Empty(t, s.stored())
}

func TestRecords_UpdatesWaitForTheOriginalTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := ids.New()
	body := protocol.ToolCallBody{CallKey: "call", Summary: protocol.ToolSummary{Action: "read_file", Status: "succeeded", Runtime: "unknown", History: "unknown"}}
	for kind, b := range map[string]any{
		"tool_update":   body,
		"tool_scope":    protocol.ToolScopeBody{ScopeID: "scope", ThreadID: "thread", TurnIDs: []protocol.ToolIdentifier{"native"}},
		"approval_link": protocol.ApprovalLinkBody{ApprovalID: "a", CallKey: "call"},
	} {
		_, err := s.records(s.machine.id, s.session, identified(record(1, turn, kind, b), "event"))
		require.ErrorIs(t, err, sessions.ErrRecordConflict)
		assert.Zero(t, s.Number("SELECT count(*) FROM turn"))
		assert.Zero(t, s.lastSeq())
	}
}

func TestRecords_ConflictsCheckOwnershipAndReceiptIdentity(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	r := identified(notice(1, turn), "first")
	other := ids.New()
	s.addMachine(other)
	answer, err := s.records(other, s.session, r, r)
	require.NoError(t, err)
	require.IsType(t, &protocol.SessionGone{}, answer)
	s.report(r)
	s.Execute("UPDATE record_receipt SET event_id='another' WHERE seq=1")
	_, err = s.records(s.machine.id, s.session, r)
	assert.ErrorIs(t, err, sessions.ErrRecordConflict)
	assert.Equal(t, 1, s.lastSeq())
}
func TestRecords_OneMiBApproval(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	card := identified(requested(1, turn, "q"), "event")
	base := `{"approvalId":"q","toolKind":"execute","title":"title","detail":{"command":"cmd"},"options":[{"optionId":"yes","kind":"allow_once","label":"Yes"}]}`
	raw := strings.Replace(base, "cmd", strings.Repeat("x", (1<<20)-len(base)-3)+"\u2028\u2029", 1)
	require.Equal(t, 1<<20, len(raw))
	card.Body = []byte(raw)
	answer, err := s.records(s.machine.id, s.session, card)
	require.NoError(t, err)
	require.Empty(t, answer.(*protocol.RecordsAck).Rejected)
}
func TestRecords_GapAndLaterCorrection(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	link := identified(record(5, ids.New(), "approval_link", protocol.ApprovalLinkBody{ApprovalID: "a", CallKey: "k"}), "link")
	prefix := 3
	m := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{notice(4, turn), link}}
	answer, err := s.sessions.Records(t.Context(), s.machine.id, m)
	require.NoError(t, err)
	require.Len(t, answer.(*protocol.RecordsAck).Rejected, 1)
}

func TestRecords_VerifiedPrefixSurvivesDatabaseFallback(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	prefix := 3
	s.refuse("record", "NEW.seq = 4")
	link := func(seq int) protocol.DurableRecord {
		return identified(record(seq, ids.New(), "approval_link", protocol.ApprovalLinkBody{ApprovalID: "a", CallKey: "k"}), ids.New())
	}
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{notice(4, turn), link(5)}}
	for range 2 {
		answer, err := s.sessions.Records(t.Context(), s.machine.id, batch)
		require.NoError(t, err)
		require.Len(t, answer.(*protocol.RecordsAck).Rejected, 2)
		require.Equal(t, 5, s.lastSeq())
	}
	s.heal("record")
	s.rejected([]protocol.RecordRejection{{Seq: 6, Reason: "invalid_record"}}, link(6))
	require.Equal(t, 1, strings.Count(s.log.String(), "there is a gap"))
	require.Equal(t, 3, s.Number("SELECT count(*) FROM record WHERE kind='notice' AND seq IS NULL"))
}

func TestRecords_EscapedSeparatorIsNotASeparator(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	a := identified(message(1, turn, "m1"), "a")
	text := strings.Repeat("x", (1<<20)-8) + `\\u2028`
	a.Body = json.RawMessage(`{"text":"` + text + `"}`)
	s.rejected([]protocol.RecordRejection{{Seq: 1, Reason: "record_too_large"}}, a)
}

func TestRecords_LateMissingScope(t *testing.T) {
	s := newSite(t, sessions.Options{})
	prev := s.startTurn()
	turn := ids.New()
	prefix := 4
	scope := identified(record(6, turn, "tool_scope", protocol.ToolScopeBody{ScopeID: "scope", ThreadID: "thread", TurnIDs: []protocol.ToolIdentifier{"native"}}), "event")
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{notice(5, prev), scope}}
	for range 2 {
		answer, err := s.sessions.Records(t.Context(), s.machine.id, batch)
		require.Nil(t, answer)
		require.ErrorIs(t, err, sessions.ErrRecordConflict)
		require.Zero(t, s.lastSeq())
		require.Zero(t, s.Number("SELECT count(*) FROM record_receipt"))
		require.Equal(t, []string{"- notice storage_error"}, s.stored())
		require.Equal(t, "interrupted", s.turn(turn).Status)
	}
}

func TestRecords_MissingOwnerInSameBatch(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := ids.New()
	prefix := 4
	link := identified(record(5, turn, "approval_link", protocol.ApprovalLinkBody{ApprovalID: "a", CallKey: "k"}), "link")
	scope := identified(record(6, turn, "tool_scope", protocol.ToolScopeBody{ScopeID: "scope", ThreadID: "thread", TurnIDs: []protocol.ToolIdentifier{"native"}}), "event")
	m := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{link, scope}}
	for range 2 {
		answer, err := s.sessions.Records(t.Context(), s.machine.id, m)
		require.Nil(t, answer)
		require.ErrorIs(t, err, sessions.ErrRecordConflict)
		require.Zero(t, s.lastSeq())
		require.Zero(t, s.Number("SELECT count(*) FROM record_receipt"))
		require.Equal(t, []string{"- notice storage_error"}, s.stored())
		require.Equal(t, "interrupted", s.turn(turn).Status)
	}
}

func TestToolHistory_MissingOwnerAndWrongScope(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	for _, r := range []protocol.DurableRecord{update(2, id, "missing", "failed"), linked(2, id, "missing", "call"), bound(2, id, "call", "scope", "thread", "native", 1, "running")} {
		_, err := s.records(s.machine.id, s.session, r)
		assert.ErrorIs(t, err, sessions.ErrRecordConflict)
	}
	assert.Equal(t, 1, s.lastSeq())
	assert.Zero(t, s.Number("SELECT count(*) FROM tool_scope"))
	s.report(scope(2, id, "plan", "thread", "native"))
	for _, name := range []string{"plan", "another"} {
		_, err := s.records(s.machine.id, s.session, scope(3, id, name, "other", "native"))
		assert.ErrorIs(t, err, sessions.ErrRecordConflict)
	}
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_scope"))
	assert.EqualValues(t, 1, s.row().Revision)
}
func TestToolHistory_ClaimIsRequiredBeforeAnAnswer(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tracked(requested(2, id, "card")))
	_, err := s.records(s.machine.id, s.session, identified(answered(3, id, "card", "no"), ids.New()))
	assert.ErrorIs(t, err, sessions.ErrRecordConflict)
	assert.Equal(t, "pending", s.approval("card").Status)
	assert.Equal(t, 2, s.lastSeq())
}
func TestToolHistory_StaleSummaryCannotEraseANewerTarget(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	body := protocol.ToolCallBody{CallKey: "a", Summary: protocol.ToolSummary{Status: "succeeded", Action: "read_file", Path: ptr(protocol.ToolPath("dir/file")), Runtime: "unsupported", History: "input_output"}}
	s.report(tracked(record(2, id, "tool_call", body)))
	s.report(update(3, id, "a", "running"))
	assert.EqualValues(t, 2, s.row().Revision)
	assert.Equal(t, "dir/file", s.Text("SELECT coalesce(path,'') FROM tool_call"))
	assert.Equal(t, "succeeded", s.Text("SELECT status FROM tool_call"))
}
func TestToolHistory_BindingContradictionRevokesOriginalScope(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id, cmd := s.prompt()
	s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", id)
	s.report(track(1, id), scope(2, id, "phase", "thread", "first"), bound(3, id, "a", "phase", "thread", "first", 1, "running"))
	s.done(cmd, `{"nativeSessionId":"other"}`)
	assert.Equal(t, "conflict", s.Text("SELECT ref_state FROM tool_call"))
	assert.Equal(t, "first", s.Text("SELECT native_turn_id FROM tool_call"))
	assert.Equal(t, 2, s.Number("SELECT revision FROM tool_segment"))
	assert.Equal(t, 2, s.Number("SELECT binding_version FROM tool_call"))
}

func TestToolHistory_SameMissingOwnerAcrossBatches(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := ids.New()
	prefix := 3
	first := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{update(4, id, "call", "failed")}}
	answer, err := s.sessions.Records(t.Context(), s.machine.id, first)
	require.NoError(t, err)
	require.Len(t, answer.(*protocol.RecordsAck).Rejected, 1)
	s.rejected([]protocol.RecordRejection{{Seq: 5, Reason: "invalid_record"}, {Seq: 6, Reason: "invalid_record"}}, linked(5, id, "card", "call"), update(6, id, "call", "failed"))
	assert.Nil(t, s.get().CurrentTurn)
	assert.True(t, s.turn(id).ToolIncomplete)
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM record WHERE kind='notice'"))
	_, err = s.records(s.machine.id, s.session, scope(7, id, "scope", "thread", "native"))
	assert.ErrorIs(t, err, sessions.ErrRecordConflict)
	assert.Equal(t, 6, s.lastSeq())
	assert.Zero(t, s.Number("SELECT count(*) FROM tool_scope"))
}

func TestToolHistory_LateGapAfterRestore(t *testing.T) {
	for _, delivery := range []string{"together", "split", "marker only"} {
		t.Run(delivery, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			id := ids.New()
			prefix := 3
			revoke := update(4, id, "missing", "failed")
			gap := tracked(record(5, id, "tool_tracking", protocol.ToolTrackingBody{Mode: "incomplete"}))
			batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix}
			switch delivery {
			case "together":
				batch.Records = []protocol.DurableRecord{revoke, gap}
			case "split":
				batch.Records = []protocol.DurableRecord{revoke}
			case "marker only":
				prefix = 4
				batch.Records = []protocol.DurableRecord{gap}
			}
			for range 2 {
				reply, err := s.recordBatch(s.machine.id, batch)
				require.NoError(t, err)
				ack := reply.(*protocol.RecordsAck)
				if delivery == "marker only" {
					require.Empty(t, ack.Rejected)
				} else {
					require.Equal(t, []protocol.RecordRejection{{Seq: 4, Reason: "invalid_record"}}, ack.Rejected)
				}
				if delivery == "split" {
					s.report(gap)
				}
				require.Equal(t, 5, s.lastSeq())
				require.Nil(t, s.get().CurrentTurn)
				require.True(t, s.turn(id).ToolIncomplete)
				require.Equal(t, "interrupted", s.turn(id).Status)
				require.Equal(t, 1, s.Number("SELECT count(*) FROM record WHERE kind='notice'"))
				require.Zero(t, s.Number("SELECT count(*) FROM tool_call"))
			}
			_, err := s.records(s.machine.id, s.session, track(6, id))
			require.ErrorIs(t, err, sessions.ErrRecordConflict)
			require.Equal(t, 5, s.lastSeq())
		})
	}
}

func TestToolHistory_UnprovenGapCannotStartATurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := ids.New()
	gap := tracked(record(1, id, "tool_tracking", protocol.ToolTrackingBody{Mode: "incomplete"}))
	_, err := s.records(s.machine.id, s.session, gap)
	require.ErrorIs(t, err, sessions.ErrRecordConflict)
	require.Zero(t, s.Number("SELECT count(*) FROM turn"))
	require.Zero(t, s.lastSeq())
}

func TestToolHistory_LateGapAfterRestoredEnd(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := ids.New()
	prefix := 2
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{tracked(ended(3, id, "completed"))}}
	_, err := s.recordBatch(s.machine.id, batch)
	require.NoError(t, err)
	open := s.startTurn()
	before := s.stored()
	gap := tracked(record(5, id, "tool_tracking", protocol.ToolTrackingBody{Mode: "incomplete"}))
	s.rejected([]protocol.RecordRejection{{Seq: 4, Reason: "invalid_record"}}, update(4, id, "missing", "failed"), gap)
	require.Equal(t, "completed", s.turn(id).Status)
	require.True(t, s.turn(id).ToolIncomplete)
	require.Equal(t, before, s.stored())
	require.Equal(t, "running", s.turn(open).Status)
	require.False(t, s.turn(open).ToolIncomplete)
	_, err = s.records(s.machine.id, s.session, tracked(record(6, open, "tool_tracking", protocol.ToolTrackingBody{Mode: "incomplete"})))
	require.ErrorIs(t, err, sessions.ErrRecordConflict)
	require.Equal(t, 5, s.lastSeq())
}

func TestToolHistory_PartialTrackingAloneIsNotEvidenceOfLostPrefix(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tracked(record(2, id, "tool_tracking", protocol.ToolTrackingBody{Mode: "incomplete"})))
	assert.True(t, s.turn(id).ToolIncomplete)
	assert.Zero(t, s.Number("SELECT count(*) FROM record WHERE kind='notice'"))
	for _, r := range []protocol.DurableRecord{linked(3, id, "missing", "call"), update(3, id, "missing", "failed")} {
		_, err := s.records(s.machine.id, s.session, r)
		assert.ErrorIs(t, err, sessions.ErrRecordConflict)
	}
	assert.Equal(t, 2, s.lastSeq())
}
func TestToolHistory_RestoredTrackedPromptKeepsTheSurvivingTail(t *testing.T) {
	s := newSite(t, sessions.Options{})
	started, _ := s.said("one")
	id := started.TurnID
	prefix := 3
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{tool(4, id, "call", "succeeded"), tracked(ended(5, id, "completed"))}}
	answer, err := s.sessions.Records(t.Context(), s.machine.id, batch)
	require.NoError(t, err)
	require.Empty(t, answer.(*protocol.RecordsAck).Rejected)
	assert.Equal(t, "enabled", s.turn(id).ToolMode)
	assert.True(t, s.turn(id).ToolIncomplete)
	assert.Equal(t, []int{1, 0, 0}, s.segmentCounts())
	assert.Nil(t, s.get().CurrentTurn)
}
