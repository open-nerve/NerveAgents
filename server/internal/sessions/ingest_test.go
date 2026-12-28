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
	r.NativeID = new(string)
	require.NoError(t, json.Unmarshal([]byte(text), r.NativeID))
	s.report(r)
	shown := last[protocol.RecordPush](s).Record
	var body protocol.AgentMessageBody
	require.NoError(t, json.Unmarshal(shown.Body, &body))
	assert.Equal(t, want, body.Text)
	assert.Equal(t, want, *shown.MessageID)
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
	// What is stored counts, not whether it is the same.
	assert.Empty(t, s.pushes(func() { s.report(message(3, turn, "other"), message(4, ids.New(), "another")) }))
	assert.Equal(t, stored, s.stored())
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

func TestRecords_NumbersAreMissing_AreStoredAndLogged(t *testing.T) {
	for name, tt := range map[string]struct {
		first, second []int
		gaps          int
	}{
		"between two messages": {[]int{1, 2}, []int{7, 8}, 1},
		"within a message":     {[]int{1}, []int{2, 5, 6}, 1},
		"at the beginning":     {nil, []int{3}, 1},
		"none":                 {[]int{1}, []int{2, 3}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			want := []string{}
			for _, seqs := range [][]int{tt.first, tt.second} {
				batch := []protocol.DurableRecord{}
				for _, seq := range seqs {
					batch = append(batch, notice(seq, turn))
					want = append(want, fmt.Sprintf("%d notice adapter_exited", seq))
				}
				if len(batch) > 0 {
					s.report(batch...)
				}
			}
			assert.Equal(t, want, s.stored())
			assert.Equal(t, tt.gaps, strings.Count(s.log.String(), `"level":"WARN"`), s.log)
		})
	}
}

// The line about a gap is the only sign of lost records, so it must mean that.
func TestRecords_ThatAreNotStored_LeaveNoGap(t *testing.T) {
	gaps := func(s *site) int { return strings.Count(s.log.String(), "there is a gap") }
	for name, tt := range map[string]struct {
		refused int // the seq that the database refuses
		batch   func(turn string) []protocol.DurableRecord
	}{
		"skipped in the middle": {0, func(turn string) []protocol.DurableRecord {
			return []protocol.DurableRecord{message(1, turn, "n1"), message(2, turn, "n1"), message(3, turn, "n3")}
		}},
		"skipped at the end": {0, func(turn string) []protocol.DurableRecord {
			return []protocol.DurableRecord{message(1, turn, "n1"), message(2, turn, "n2"), message(3, turn, "n1")}
		}},
		"refused in the middle": {2, func(turn string) []protocol.DurableRecord {
			return []protocol.DurableRecord{notice(1, turn), notice(2, turn), notice(3, turn)}
		}},
		"refused at the end": {3, func(turn string) []protocol.DurableRecord {
			return []protocol.DurableRecord{notice(1, turn), notice(2, turn), notice(3, turn)}
		}},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			s.refuse("record", fmt.Sprintf(`NEW.seq = %d`, tt.refused))
			batch := tt.batch(turn)
			s.report(batch...)
			s.heal("record")
			assert.Len(t, s.stored(), 2)
			assert.Equal(t, 3, s.lastSeq())
			s.report(notice(4, turn), notice(5, turn))
			assert.Zero(t, gaps(s), s.log)

			s.report(batch...) // again, as the confirmation was lost
			assert.Equal(t, 5, s.lastSeq(), "it never goes down")
			s.report(batch[0], notice(6, turn)) // an old one does not make the new one a gap
			assert.Zero(t, gaps(s), s.log)

			s.report(notice(9, turn))
			assert.Equal(t, 1, gaps(s), s.log)
			assert.Contains(t, s.log.String(), `"last":6,"next":9`)
		})
	}
	t.Run("lost before the one that is refused", func(t *testing.T) {
		s := newSite(t, sessions.Options{})
		turn := s.startTurn()
		s.report(notice(1, turn))
		s.refuse("record", `NEW.seq = 4`)
		s.report(notice(4, turn), notice(5, turn))
		assert.Equal(t, 1, gaps(s), s.log)
		assert.Contains(t, s.log.String(), `"last":1,"next":4`)
	})
}

// What cannot be right is left out, and confirmed all the same: the machine would
// report it for ever.
func TestRecords_ThatConflict_AreSkippedAndConfirmed(t *testing.T) {
	s := newSite(t, sessions.Options{})
	other := s.addSession(s.machine.id)
	elsewhere := ids.New()
	s.Execute(`INSERT INTO turn (id, session_id, number, status, started_at) VALUES ($1, $2, 1, 'running', now())`, elsewhere, other)
	turn := s.startTurn()
	s.report(message(1, turn, "n1"), requested(2, turn, "a1"), answered(3, turn, "a1", "yes"), requested(4, turn, "a2"))

	conflicts := map[string]protocol.DurableRecord{
		"a message that is there":                message(5, turn, "n1"),
		"an approval that is there":              requested(5, turn, "a2"),
		"an approval that is unknown":            answered(5, turn, "a9", "yes"),
		"an approval that is resolved":           expired(5, turn, "a1"),
		"a turn of another session":              message(5, elsewhere, "n5"),
		"the end of a turn of another session":   ended(5, elsewhere, "completed"),
		"a turn with an id that nobody gave out": message(5, "secret\n"+strings.Repeat("x", 5000), "n5"),
	}
	before := s.stored()
	for name, r := range conflicts {
		t.Run(name, func(t *testing.T) {
			logged := strings.Count(s.log.String(), "a record is skipped")
			assert.Empty(t, s.pushes(func() { s.report(r) }))
			assert.Equal(t, before, s.stored())
			assert.Equal(t, logged+1, strings.Count(s.log.String(), "a record is skipped"))
		})
	}
	assert.Equal(t, "answered", s.approval("a1").Status)
	assert.Equal(t, "pending", s.approval("a2").Status)
	assert.Equal(t, 2, s.Number(`SELECT count(*) FROM turn`))

	// They do not keep the others of the same message from being stored.
	batch := []protocol.DurableRecord{message(6, turn, "n6")}
	for _, r := range conflicts {
		r.Seq = 6 + len(batch)
		batch = append(batch, r)
	}
	batch = append(batch, ended(20, turn, "completed"), ended(21, turn, "failed"), message(22, turn, "n7"))
	s.report(batch...)
	assert.Equal(t, append(before, "6 agent_message n6", "20 turn_end completed", "22 agent_message n7"), s.stored())
	assert.Equal(t, "completed", s.turn(turn).Status)
	assert.Empty(t, s.pushes(func() { s.report(ended(23, turn, "failed")) }), "one turn_end is all that a turn has")
	assert.Equal(t, "running", s.turn(elsewhere).Status)
	assert.NotContains(t, s.log.String(), "ERROR", "the database had nothing to refuse")
}

func TestRecords_OneThatTheDatabaseRefuses_CostsOnlyItself(t *testing.T) {
	for name, tt := range map[string]struct {
		table, condition string
		skipped          int // the seq
	}{
		"a message":                    {"record", `NEW.seq = 2`, 2},
		"the approval of a request":    {"approval", `NEW.approval_id = 'a1'`, 3},
		"the turn that a request sets": {"turn", `NEW.status = 'awaiting_approval'`, 3},
		"the end of the turn":          {"session", `NEW.updated_at > OLD.updated_at`, 5},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn := s.startTurn()
			s.pass(time.Second)
			s.refuse(tt.table, tt.condition)
			batch := []protocol.DurableRecord{message(1, turn, "n1"), message(2, turn, "n2"), requested(3, turn, "a1"),
				message(4, turn, "n4"), ended(5, turn, "completed")}
			s.report(batch...)
			want := []string{"1 agent_message n1", "2 agent_message n2", "3 approval_requested a1", "4 agent_message n4", "5 turn_end completed"}
			want = append(want[:tt.skipped-1], want[tt.skipped:]...)
			assert.Equal(t, want, s.stored())

			// Nothing is missing: what follows the one that is skipped is no gap.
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
	assert.Equal(t, []string{"1 agent_message n1"}, s.stored())
	s.heal("record")
	s.report(batch...)
	assert.Equal(t, []string{"1 agent_message n1", "2 agent_message n2", "3 agent_message n3", "4 agent_message n4"}, s.stored())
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
		r := notice(i+10, turn)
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
	if strings.Contains(q.SQL, "INSERT INTO record") {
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
	s.report(notice(1, turn), notice(2, turn), notice(3, turn), notice(4, turn))
	require.Len(t, s.stored(), 3)

	require.Len(t, seen.of, 5, "the first attempt ends at the first record, then each has its own")
	for i := 1; i < len(seen.of); i++ {
		assert.True(t, seen.of[i].After(seen.of[i-1]), "the limit starts anew for each: %v", seen.of)
	}
}

// The machine keeps what is not confirmed, and reports it again.
func TestRecords_NobodyKnowsWhetherTheyAreStored_AreNotConfirmed(t *testing.T) {
	for name, carriedOut := range map[string]bool{"they are": true, "they are not": false} {
		t.Run(name, func(t *testing.T) {
			var line testutil.DatabaseLine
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
	s.report(message(1, turn, "n1"), message(2, turn, "n2"), requested(3, turn, "a1"))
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
