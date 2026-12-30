//go:build integration

package sessions_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
)

func tracked(r protocol.DurableRecord) protocol.DurableRecord {
	return identified(r, fmt.Sprintf("event_%d", r.Seq))
}

func track(seq int, id string) protocol.DurableRecord {
	return tracked(record(seq, id, "tool_tracking", protocol.ToolTrackingBody{Mode: "enabled"}))
}

func (s *site) tracking() string {
	s.t.Helper()
	id := s.startTurn()
	s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", id)
	s.report(track(1, id))
	return id
}

func tool(seq int, id, key string, status protocol.ToolStatus) protocol.DurableRecord {
	return tracked(record(seq, id, "tool_call", protocol.ToolCallBody{
		CallKey: protocol.ToolIdentifier(key),
		Summary: protocol.ToolSummary{Action: "run_command", Status: status, Runtime: "unknown", History: "unknown"},
	}))
}

func update(seq int, id, key string, status protocol.ToolStatus) protocol.DurableRecord {
	r := tool(seq, id, key, status)
	r.Kind = "tool_update"
	return r
}

func linked(seq int, id, card, key string) protocol.DurableRecord {
	return tracked(record(seq, id, "approval_link", protocol.ApprovalLinkBody{ApprovalID: card, CallKey: protocol.ToolIdentifier(key)}))
}

func scope(seq int, id, phase, thread, native string) protocol.DurableRecord {
	return tracked(record(seq, id, "tool_scope", protocol.ToolScopeBody{
		ScopeID: protocol.ToolIdentifier(phase), ThreadID: protocol.ToolIdentifier(thread),
		TurnIDs: []protocol.ToolIdentifier{protocol.ToolIdentifier(native)},
	}))
}

func bound(seq int, id, key, phase, thread, native string, version int, status protocol.ToolStatus) protocol.DurableRecord {
	ref := &protocol.ToolRef{
		Driver: "codex", Format: 1, ScopeID: protocol.ToolIdentifier(phase), BindingVersion: version, State: "pending",
		ThreadID: ptr(protocol.ToolIdentifier(thread)), ItemID: ptr(protocol.ToolIdentifier("item")),
		ItemType: ptr(protocol.ToolItemType("commandExecution")),
	}
	if native != "" {
		ref.NativeTurnID = ptr(protocol.ToolIdentifier(native))
		ref.State = "confirmed"
	}
	return tracked(record(seq, id, "tool_call", protocol.ToolCallBody{
		CallKey: protocol.ToolIdentifier(key), Ref: ref,
		Summary: protocol.ToolSummary{Action: "run_command", Status: status, Runtime: "unknown", History: "input_output"},
	}))
}

func (s *site) segmentCounts() []int {
	s.t.Helper()
	// Independent recount. The expected classifications use the fixture's public option ids.
	assert.Zero(s.t, s.Number(`
 SELECT count(*) FROM tool_segment s WHERE
  (calls,pending,running,failed,cancelled,unknown) IS DISTINCT FROM
   (SELECT ROW(
    count(*)::int,
    count(*) FILTER (WHERE status='pending')::int,
    count(*) FILTER (WHERE status='running')::int,
    count(*) FILTER (WHERE status='failed')::int,
    count(*) FILTER (WHERE status='cancelled')::int,
    count(*) FILTER (WHERE status='unknown')::int
   ) FROM tool_call t WHERE t.segment_id=s.segment_id)
  OR (approvals,awaiting,approved,rejected,expired) IS DISTINCT FROM
   (SELECT ROW(
    count(*)::int,
    count(*) FILTER (WHERE status='pending')::int,
    count(*) FILTER (WHERE option_id='yes')::int,
    count(*) FILTER (WHERE option_id='no')::int,
    count(*) FILTER (WHERE status='expired')::int
   ) FROM approval a WHERE a.segment_id=s.segment_id)`))
	return []int{
		s.Number("SELECT COALESCE(sum(calls),0) FROM tool_segment"),
		s.Number("SELECT COALESCE(sum(failed),0) FROM tool_segment"),
		s.Number("SELECT COALESCE(sum(running),0) FROM tool_segment"),
	}
}

func TestToolHistory(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	assert.Equal(t, "enabled", s.turn(id).ToolMode)
	all := []protocol.DurableRecord{
		tool(2, id, "A", "running"), tool(3, id, "B", "running"), update(4, id, "B", "failed"),
		tracked(message(5, id, "m")), update(6, id, "A", "succeeded"),
	}
	for i, r := range all {
		s.report(r)
		assert.Equal(t, [][]int{{1, 0, 1}, {2, 0, 2}, {2, 1, 1}, {2, 1, 1}, {2, 1, 0}}[i], s.segmentCounts())
		assert.EqualValues(t, i+2, s.row().Revision)
		assert.Equal(t, i+2, s.Number("SELECT revision FROM tool_segment"))
	}
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_segment"))
	assert.Equal(t, "AB", s.Text("SELECT string_agg(call_key,'' ORDER BY record_id) FROM tool_call"))
	assert.Zero(t, s.Number("SELECT count(*) FROM record WHERE kind='tool_call' AND (body<>'{}' OR native_id IS NOT NULL)"))
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_segment s JOIN record r ON r.id=s.closed_at_record_id AND r.kind='agent_message'"))
	assert.Equal(t, "6", string(last[protocol.TimelineChangedPush](s).Revision))
	n := len(s.recorder.Events())
	s.report(all...)
	s.report(tool(7, id, "A", "running"), update(8, id, "A", "running"))
	assert.Len(t, s.recorder.Events(), n)
	assert.Equal(t, []int{2, 1, 0}, s.segmentCounts())
	assert.EqualValues(t, 6, s.row().Revision)
	s.report(tracked(message(9, id, "another")), tracked(notice(10, id)), tool(11, id, "C", "pending"), tracked(notice(12, id)), tool(13, id, "D", "cancelled"))
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM tool_segment"))
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_segment s JOIN record r ON r.id=s.after_record_id WHERE r.native_id='another' AND s.cancelled=1 AND s.pending=1 AND s.revision=7"))
	assert.EqualValues(t, 7, s.row().Revision)
	assert.Zero(t, s.Number("SELECT count(*) FROM record WHERE seq>=9 AND revision<>7"))
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM tool_call WHERE revision=7"))
}

func TestToolHistory_HeaderHint(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	first := bound(2, id, "A", "phase", "private-thread", "", 1, "running")
	var call protocol.ToolCallBody
	require.NoError(t, json.Unmarshal(first.Body, &call))
	call.Summary.Hint = ptr(protocol.ToolHint("git_log"))
	first.Body = json.RawMessage(encoded(call))
	s.report(first, tool(3, id, "B", "running"))
	assert.JSONEq(t, `{"action":"run_command","hint":"git_log"}`, s.Text("SELECT body::text FROM record WHERE seq=2"))
	assert.JSONEq(t, `{}`, s.Text("SELECT body::text FROM record WHERE seq=3"))

	path := "/segments/" + s.Text("SELECT segment_id::text FROM tool_segment") + "/records"
	epoch := s.history().Epoch
	check := func(hint *protocol.ToolHint, status protocol.ToolStatus) {
		t.Helper()
		page := historyGet[protocol.SegmentPage](s, epoch, path, "")
		require.Len(t, page.Records, 2)
		assert.NotContains(t, encoded(page), "private-thread")
		assert.NotContains(t, encoded(page), "private-extra")
		var a, b protocol.ToolOverview
		require.NoError(t, json.Unmarshal(page.Records[0].Body, &a))
		require.NoError(t, json.Unmarshal(page.Records[1].Body, &b))
		assert.Equal(t, hint, a.Summary.Hint)
		assert.Equal(t, status, a.Summary.Status)
		assert.Nil(t, b.Summary.Hint)
	}
	check(call.Summary.Hint, "running")
	// A status-only update preserves the first hint. An older call never
	// acquires a hint from a later update or from a different call.
	call.CallKey, call.Ref, call.Summary.Status = "B", nil, "succeeded"
	s.report(update(4, id, "A", "succeeded"), tracked(record(5, id, "tool_update", call)))
	check(call.Summary.Hint, "succeeded")
	assert.JSONEq(t, `{}`, s.Text("SELECT body::text FROM record WHERE seq=3"))
	firstHint := call.Summary.Hint
	call.CallKey, call.Summary.Hint = "A", ptr(protocol.ToolHint("git_diff"))
	s.report(tracked(record(6, id, "tool_update", call)))
	check(firstHint, "succeeded")

	// The writer may learn a different action later. Never pair an old
	// hint with a new action, even if both are individually valid.
	call.Summary.Action, call.Summary.Hint = "search", nil
	s.report(tracked(record(7, id, "tool_update", call)))
	assert.Equal(t, "search", s.Text("SELECT action FROM tool_call WHERE call_key='A'"))
	check(nil, "succeeded")

	// A foreign or damaged body must not send untrusted text to the page.
	s.Execute(`UPDATE record SET body='{"action":"search","hint":"rg_search","extra":"private-extra"}' WHERE seq=2`)
	s.Execute(`UPDATE record SET body='{"action":"run_command","hint":"rg_search","note":"private-extra"}' WHERE seq=3`)
	check(ptr(protocol.ToolHint("rg_search")), "succeeded")
	s.Execute(`UPDATE record SET body='{"action":"search","hint":"private-extra"}' WHERE seq=2`)
	check(nil, "succeeded")
}

func TestToolHistory_HeaderPreview(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	const command = "/bin/bash -lc 'ls -a; head -100 README* | head -120'"
	header := func(r protocol.DurableRecord, line string, hint *protocol.ToolHint) protocol.DurableRecord {
		t.Helper()
		var call protocol.ToolCallBody
		require.NoError(t, json.Unmarshal(r.Body, &call))
		call.Summary.Preview, call.Summary.Hint = &line, hint
		r.Body = json.RawMessage(encoded(call))
		return r
	}
	first := header(bound(2, id, "A", "phase", "private-thread", "", 1, "running"), command, nil)
	hint := ptr(protocol.ToolHint("git_log"))
	second := header(tool(3, id, "B", "running"), "git log --oneline", hint)
	sensitive := header(tool(4, id, "C", "running"), "git log --password=fixture_MARK --oneline", hint)
	old := tool(5, id, "D", "running")
	s.report(first, second, sensitive, old)
	assert.JSONEq(t, `{"action":"run_command","preview":"/bin/bash -lc 'ls -a; head -100 README* | head -120'"}`, s.Text("SELECT body::text FROM record WHERE seq=2"))
	assert.JSONEq(t, `{"action":"run_command","preview":"git log --oneline","hint":"git_log"}`, s.Text("SELECT body::text FROM record WHERE seq=3"))
	assert.JSONEq(t, `{"action":"run_command","hint":"git_log","preview":"git log --password=*** --oneline"}`, s.Text("SELECT body::text FROM record WHERE seq=4"))
	assert.JSONEq(t, `{}`, s.Text("SELECT body::text FROM record WHERE seq=5"))

	path := "/segments/" + s.Text("SELECT segment_id::text FROM tool_segment") + "/records"
	epoch := s.history().Epoch
	check := func(status protocol.ToolStatus) {
		t.Helper()
		page := historyGet[protocol.SegmentPage](s, epoch, path, "")
		require.Len(t, page.Records, 4)
		assert.NotContains(t, encoded(page), "private-thread")
		assert.NotContains(t, encoded(page), "fixture_MARK")
		for i, want := range []*string{ptr(command), ptr("git log --oneline"), ptr("git log --password=*** --oneline"), nil} {
			var call protocol.ToolOverview
			require.NoError(t, json.Unmarshal(page.Records[i].Body, &call))
			assert.Equal(t, status, call.Summary.Status)
			assert.Equal(t, want, call.Summary.Preview)
		}
	}
	check("running")
	// A lost acknowledgement must not reapply the call. An altered copy
	// of an already received event must still fail identity verification.
	s.report(first, second, sensitive, old)
	_, err := s.records(s.machine.id, s.session, header(old, "ls -a", nil))
	require.ErrorIs(t, err, sessions.ErrRecordConflict)
	// Later reports can change status but never rewrite the first header
	// or backfill a preview for an older call.
	s.report(update(6, id, "A", "succeeded"), header(update(7, id, "B", "succeeded"), "git log -5", hint),
		update(8, id, "C", "succeeded"), header(update(9, id, "D", "succeeded"), "ls -a", nil))
	check("succeeded")
	assert.Equal(t, 4, s.Number("SELECT count(*) FROM tool_call"))
	assert.Zero(t, s.Number("SELECT count(*) FROM record WHERE body::text LIKE '%fixture_MARK%' OR body::text LIKE '%git log -5%'"))
}

func TestToolHistory_SegmentsAndApprovals(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	request := tracked(requested(2, id, "card"))
	s.report(request, tracked(message(3, id, "first")), tool(4, id, "call", "running"), tracked(requested(5, id, "pending")))
	first := s.approval("card")
	require.NotNil(t, first.SegmentID)
	assert.Equal(t, first.RecordID, *first.SegmentID)
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM tool_segment"))
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_segment WHERE approvals=1 AND calls=0"))
	s.report(linked(6, id, "card", "call"))
	card := s.approval("card")
	assert.Equal(t, first.SegmentID, card.SegmentID)
	assert.Equal(t, ptr("call"), card.CallKey)
	assert.EqualValues(t, 3, card.Revision)
	assert.EqualValues(t, 3, s.Number("SELECT revision FROM tool_segment WHERE segment_id=$1", *first.SegmentID))
	assert.Equal(t, 3, s.Number("SELECT revision FROM tool_call WHERE call_key='call'"))
	assert.Equal(t, 3, s.Number("SELECT revision FROM tool_segment WHERE calls=1"))
	s.report(linked(7, id, "card", "call"))
	assert.EqualValues(t, 3, s.row().Revision)
	no := s.answer("card", "no")
	assert.EqualValues(t, 4, s.approval("card").Revision)
	s.report(identified(answered(8, id, "card", "no"), no))
	assert.EqualValues(t, 5, s.approval("card").Revision)
	assert.Nil(t, s.approval("card").AnswerCommandID)
	assert.Equal(t, []int{1, 0, 1}, s.segmentCounts())
	s.report(tracked(expired(9, id, "card")))
	assert.EqualValues(t, 5, s.row().Revision)
	assert.False(t, s.turn(id).ToolIncomplete)
	s.report(tracked(ended(10, id, "cancelled")))
	assert.Equal(t, []int{1, 0, 0}, s.segmentCounts())
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_segment WHERE unknown=1 AND expired=1 AND revision=6"))
	assert.EqualValues(t, 6, s.approval("pending").Revision)
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_segment WHERE rejected=1 AND revision=5"))
	next := s.startTurn()
	s.report(update(11, id, "call", "failed"))
	assert.Equal(t, []int{1, 1, 0}, s.segmentCounts())
	assert.Equal(t, next, s.get().CurrentTurn.ID)
	assert.Equal(t, "cancelled", s.turn(id).Status)
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM record WHERE kind='turn_end'"))
}

func TestToolHistory_Claim(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tracked(requested(2, id, "card")))
	responses := make([]*httptest.ResponseRecorder, 2)
	atOnce(2, func(i int) { responses[i] = s.reply("card", []string{"yes", "no"}[i]) })
	assert.Equal(t, 1, count(responses, http.StatusAccepted))
	assert.Equal(t, 1, count(responses, http.StatusConflict))
	require.Len(t, s.machine.commands("answer_approval"), 1)
	old := s.machine.commands("answer_approval")[0].CommandID
	assert.Equal(t, ptr(old), s.approval("card").AnswerCommandID)
	assert.EqualValues(t, 3, s.row().Revision)
	s.fail(old, because(protocol.ErrorCodeInternal))
	assert.Nil(t, s.approval("card").AnswerCommandID)
	assert.EqualValues(t, 4, s.row().Revision)
	assert.Equal(t, 4, s.Number("SELECT revision FROM tool_segment"))
	next := s.answer("card", "yes")
	assert.EqualValues(t, 5, s.row().Revision)
	s.report(identified(answered(3, id, "card", "yes"), old))
	assert.EqualValues(t, 5, s.row().Revision)
	assert.Equal(t, ptr(next), s.approval("card").AnswerCommandID)
	s.done(next, "{}")
	assert.Equal(t, "pending", s.approval("card").Status)
	s.report(identified(answered(4, id, "card", "yes"), next))
	assert.Equal(t, "answered", s.approval("card").Status)
	assert.Equal(t, 6, s.Number("SELECT revision FROM tool_segment"))
	assert.Equal(t, []int{0, 0, 0}, s.segmentCounts())
}

func TestToolHistory_ScopesAndConflicts(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(scope(2, id, "plan", "thread", "native"), bound(3, id, "A", "plan", "thread", "native", 1, "succeeded"))
	s.report(scope(4, id, "run", "thread", "second"), bound(5, id, "B", "run", "thread", "second", 1, "failed"))
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM tool_call WHERE ref_state='confirmed'"))
	s.report(bound(6, id, "C", "plan", "thread", "native", 1, "succeeded"))
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM tool_call WHERE ref_state='conflict' AND revision=4"))
	assert.Equal(t, "confirmed", s.Text("SELECT ref_state FROM tool_call WHERE call_key='B'"))
	assert.Equal(t, []int{3, 1, 0}, s.segmentCounts())
	assert.Equal(t, 3, s.Number("SELECT count(*) FROM record WHERE kind='tool_call' AND body='{}'"))
	s.report(scope(7, id, "run", "thread", "third"))
	moved := bound(8, id, "B", "run", "thread", "third", 2, "succeeded")
	moved.Kind = "tool_update"
	s.report(moved)
	assert.Equal(t, "second", s.Text("SELECT native_turn_id FROM tool_call WHERE call_key='B'"))
	assert.Equal(t, "conflict", s.Text("SELECT ref_state FROM tool_call WHERE call_key='B'"))
	assert.Equal(t, []int{3, 1, 0}, s.segmentCounts())
	assert.NoError(t, s.sessions.Remove(t.Context(), s.session))
	for _, table := range []string{"tool_call", "tool_segment", "record_receipt", "tool_scope", "tool_scope_turn", "record", "approval"} {
		assert.Zero(t, s.Number("SELECT count(*) FROM "+table))
	}
}

func TestToolHistory_UnknownOwnership(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.startTurn()
	for _, r := range []protocol.DurableRecord{track(1, id), tool(1, id, "call", "running"), scope(1, id, "phase", "thread", "native"), update(1, ids.New(), "call", "failed")} {
		_, err := s.records(s.machine.id, s.session, r)
		assert.ErrorIs(t, err, sessions.ErrRecordConflict)
	}
	assert.Zero(t, s.row().Revision)
	assert.Zero(t, s.Number("SELECT count(*) FROM tool_segment"))
}

func TestToolHistory_Rollback(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	before := len(s.recorder.Events())
	s.cut("record_receipt", "NEW.seq=4")
	_, err := s.records(s.machine.id, s.session, tool(2, id, "key", "pending"), tracked(requested(3, id, "card")), tracked(ended(4, id, "failed")))
	require.Error(t, err)
	assert.Len(t, s.recorder.Events(), before)
	assert.EqualValues(t, 1, s.row().Revision)
	assert.Equal(t, 1, s.lastSeq())
	for _, table := range []string{"tool_call", "tool_segment", "record", "approval"} {
		assert.Zero(t, s.Number("SELECT count(*) FROM "+table))
	}
}

func TestToolHistory_EndsAndLatePrompt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id, old := s.prompt()
	s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", id)
	s.report(track(1, id), bound(2, id, "a", "plan", "thread", "", 1, "pending"), tracked(requested(3, id, "card")), tool(4, id, "b", "failed"))
	s.report(tracked(ended(5, id, "completed")))
	next, current := s.prompt()
	s.done(current, `{"nativeSessionId":"current"}`)
	s.done(old, `{"nativeSessionId":"thread"}`)
	assert.Equal(t, ptr("current"), s.row().NativeSessionID)
	assert.Equal(t, next, s.get().CurrentTurn.ID)
	assert.Equal(t, "thread", s.Text("SELECT thread_id FROM tool_scope WHERE turn_id=$1", id))
	assert.Equal(t, "unknown", s.Text("SELECT status FROM tool_call WHERE call_key='a'"))
	assert.Equal(t, []int{2, 1, 0}, s.segmentCounts())
	assert.Equal(t, "expired", s.approval("card").Status)
}

func TestToolHistory_ForceEnd(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id, cmd := s.prompt()
	s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", id)
	s.report(track(1, id), tool(2, id, "A", "running"), tool(3, id, "B", "failed"), tracked(message(4, id, "m")), tracked(requested(5, id, "card")))
	s.fail(cmd, because(protocol.ErrorCodeCommandResultUnknown))
	assert.Equal(t, "failed", s.turn(id).Status)
	assert.Equal(t, []int{2, 1, 0}, s.segmentCounts())
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM tool_segment WHERE closed_at_record_id IS NOT NULL AND revision=2"))
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_segment WHERE unknown=1"))
	assert.Equal(t, "expired", s.approval("card").Status)
}

func TestToolHistory_PendingEnds(t *testing.T) {
	for _, tt := range []struct {
		code protocol.ErrorCode
		gap  bool
	}{{"no_turn_in_progress", false}, {"command_result_unknown", true}} {
		t.Run(string(tt.code), func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			id, cmd := s.prompt()
			s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", id)
			s.fail(cmd, because(tt.code))
			assert.Equal(t, tt.gap, s.turn(id).ToolIncomplete)
			assert.Equal(t, "pending", s.turn(id).ToolMode)
			assert.Nil(t, s.get().CurrentTurn)
		})
	}
}

func TestToolHistory_OnlyCapabilityAndBindingChanged(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(bound(2, id, "a", "phase", "thread", "", 1, "running"))
	s.report(scope(3, id, "phase", "thread", "native"))
	assert.EqualValues(t, 2, s.row().Revision)
	result := bound(4, id, "a", "phase", "thread", "native", 2, "running")
	result.Kind = "tool_update"
	s.report(result)
	assert.Equal(t, "confirmed", s.Text("SELECT ref_state FROM tool_call"))
	assert.Equal(t, 3, s.Number("SELECT revision FROM tool_call"))
	capability := tracked(record(5, id, "tool_update", protocol.ToolCallBody{CallKey: "a", Summary: protocol.ToolSummary{Action: "run_command", Status: "running", History: "input_output", Runtime: "output"}}))
	s.report(capability)
	assert.Equal(t, "confirmed", s.Text("SELECT ref_state FROM tool_call"))
	assert.Equal(t, "output", s.Text("SELECT runtime FROM tool_call"))
	assert.EqualValues(t, 4, s.row().Revision)
	assert.Equal(t, 4, s.Number("SELECT revision FROM tool_segment"))
	assert.Equal(t, 4, s.Number("SELECT revision FROM tool_call"))
	assert.Equal(t, []int{1, 0, 1}, s.segmentCounts())
}

func TestToolHistory_AssociationBeforeAndAfter(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	a, b := tracked(requested(2, id, "a")), tracked(requested(5, id, "b"))
	a.CallKey, b.CallKey = ptr("work"), ptr("work")
	s.report(a, tracked(message(3, id, "message")))
	assert.Nil(t, s.approval("a").CallKey)
	s.report(tool(4, id, "work", "running"), b)
	assert.Equal(t, ptr("work"), s.approval("a").CallKey)
	assert.Equal(t, ptr("work"), s.approval("b").CallKey)
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM tool_segment WHERE revision=3"))
	assert.Equal(t, 2, s.Number("SELECT count(*) FROM approval WHERE pending_call_key IS NULL AND revision=3"))
	assert.Equal(t, []int{1, 0, 1}, s.segmentCounts())
	s.report(tracked(ended(6, id, "completed")))
	next := s.startTurn()
	s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", next)
	s.report(track(7, next), tool(8, next, "other", "running"))
	_, err := s.records(s.machine.id, s.session, linked(9, next, "a", "other"))
	assert.ErrorIs(t, err, sessions.ErrRecordConflict)
	assert.Equal(t, ptr("work"), s.approval("a").CallKey)
}

func TestToolHistory_OnlyUniquelyClassifiedDecisionsCount(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	decisions := []struct {
		card    string
		options []protocol.ApprovalOption
	}{
		{"allow", []protocol.ApprovalOption{{OptionID: "choice", Kind: "allow_always", Label: "A"}}},
		{"refuse", []protocol.ApprovalOption{{OptionID: "choice", Kind: "reject_always", Label: "A"}}},
		{"changed", []protocol.ApprovalOption{{OptionID: "removed", Kind: "allow_once", Label: "A"}}},
		{"ambiguous", []protocol.ApprovalOption{{OptionID: "choice", Kind: "allow_once", Label: "A"}, {OptionID: "choice", Kind: "reject_once", Label: "B"}}},
	}
	seq := 2
	for _, d := range decisions {
		req := protocol.ApprovalRequestedBody{ApprovalID: d.card, ToolKind: "execute", Title: "decide", Options: d.options, Detail: protocol.ApprovalDetail{Command: ptr("example")}}
		s.report(tracked(record(seq, id, "approval_requested", req)))
		// A restored decision may have been issued by an older client. Its
		// selected option may no longer identify an unambiguous outcome.
		command := s.answer(d.card, "choice")
		s.report(identified(answered(seq+1, id, d.card, "choice"), command))
		seq += 2
	}
	assert.Equal(t, 1, s.Number("SELECT count(*) FROM tool_segment WHERE approvals=4 AND awaiting=0 AND approved=1 AND rejected=1 AND expired=0 AND calls=0"))
	assert.Equal(t, 4, s.Number("SELECT count(*) FROM approval WHERE status='answered'"))
}

func TestToolHistory_StaleUnknownCannotEraseConfirmedPath(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	body := protocol.ToolCallBody{CallKey: "a", Summary: protocol.ToolSummary{Status: "succeeded", Action: "read_file", Path: ptr(protocol.ToolPath("dir/file")), Runtime: "unsupported", History: "input_output"}}
	s.report(tracked(record(2, id, "tool_call", body)))
	body.Summary.Status, body.Summary.Path = "unknown", nil
	s.report(tracked(record(3, id, "tool_update", body)))
	require.Equal(t, "dir/file", s.Text("SELECT coalesce(path,'') FROM tool_call"))
	require.EqualValues(t, 2, s.row().Revision)
}

func TestToolHistory_StaleAnswerAfterFinal(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tracked(requested(2, id, "card")))
	old := s.answer("card", "no")
	s.fail(old, because(protocol.ErrorCodeInternal))
	fresh := s.answer("card", "yes")
	s.report(identified(answered(3, id, "card", "yes"), fresh))
	before := s.row().Revision
	s.report(identified(answered(4, id, "card", "no"), old))
	require.Equal(t, before, s.row().Revision)
	require.Equal(t, ptr("yes"), s.approval("card").OptionID)
	require.Equal(t, 1, s.Number("SELECT approved FROM tool_segment"))
	require.Equal(t, "answered", s.approval("card").Status)
}

func TestToolHistory_SuffixLossAcrossOriginalOwner(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tracked(requested(2, id, "card")))
	prefix := 3
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{tracked(message(4, id, "m")), identified(answered(5, id, "card", "yes"), ids.New())}}
	_, err := s.recordBatch(s.machine.id, batch)
	require.NoError(t, err)
	require.Equal(t, "answered", s.approval("card").Status)
}

func TestToolHistory_EarlyEndBeforeDeliveryOutcome(t *testing.T) {
	for _, result := range []string{"unknown", "success"} {
		t.Run(result, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			p, _ := s.said("one")
			id, c := p.TurnID, p.CommandID
			s.report(tracked(ended(1, id, "interrupted")))
			before := s.row().Revision
			stored := s.stored()
			require.False(t, s.turn(id).ToolIncomplete)
			if result == "unknown" {
				observed := s.pushes(func() { s.fail(c, because(protocol.ErrorCodeCommandResultUnknown)) })
				require.Empty(t, observed, "coverage alone must not repeat a legacy turn update")
			} else {
				s.done(c, `{"nativeSessionId":"native"}`)
			}
			require.True(t, s.turn(id).ToolIncomplete)
			require.EqualValues(t, before+1, s.row().Revision)
			require.EqualValues(t, before+1, s.turn(id).Revision)
			require.Equal(t, stored, s.stored(), "late delivery evidence must not append a notice after the end")
		})
	}
}

func TestToolHistory_ChangedTargetMustNotSupplyResult(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(scope(2, id, "plan", "thread", "one"), scope(3, id, "plan", "thread", "two"), bound(4, id, "A", "plan", "thread", "one", 1, "running"))
	wrong := bound(5, id, "A", "plan", "thread", "two", 2, "failed")
	wrong.Kind = "tool_update"
	s.report(wrong)
	require.Equal(t, "conflict", s.Text("SELECT ref_state FROM tool_call"))
	require.Equal(t, "one", s.Text("SELECT native_turn_id FROM tool_call"))
	require.Equal(t, "running", s.Text("SELECT status FROM tool_call"))
	require.Equal(t, []int{1, 0, 1}, s.segmentCounts())
}

func TestToolHistory_AnswerWithDifferentEnvelopeTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	prev := s.startTurn()
	s.report(ended(1, prev, "completed"))
	id := s.startTurn()
	s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", id)
	s.report(track(2, id), tracked(requested(3, id, "card")))
	cmd := s.answer("card", "yes")
	_, err := s.records(s.machine.id, s.session, identified(answered(4, prev, "card", "yes"), cmd))
	require.NoError(t, err)
	require.Equal(t, "answered", s.approval("card").Status)
	require.Equal(t, "running", s.turn(id).Status)
	require.Equal(t, "completed", s.turn(prev).Status)
	require.Equal(t, 1, s.Number("SELECT approved FROM tool_segment WHERE turn_id=$1", id))
}

func TestToolHistory_ConflictedIdentityResolvedLater(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(scope(2, id, "phase", "thread", "native"), bound(3, id, "A", "phase", "thread", "native", 1, "running"))
	first := bound(4, id, "B", "phase", "thread", "", 1, "running")
	s.report(first)
	conflict := bound(5, id, "B", "phase", "thread", "", 2, "failed")
	conflict.Kind = "tool_update"
	var body protocol.ToolCallBody
	require.NoError(t, json.Unmarshal(conflict.Body, &body))
	body.Ref.State = "conflict"
	var err error
	conflict.Body, err = protocol.Marshal(body)
	require.NoError(t, err)
	s.report(conflict)
	later := bound(6, id, "B", "phase", "thread", "native", 3, "failed")
	later.Kind = "tool_update"
	s.report(later)
	require.Equal(t, 2, s.Number("SELECT count(*) FROM tool_call WHERE ref_state='conflict'"))
}

func TestToolHistory_RejectedStartWithUpdate(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tracked(ended(2, id, "completed")))
	batch := &protocol.Records{Type: "records", SessionID: s.session, Records: []protocol.DurableRecord{tool(3, id, "A", "running"), update(4, id, "A", "failed")}}
	answer, err := s.recordBatch(s.machine.id, batch)
	require.NoError(t, err)
	require.Len(t, answer.(*protocol.RecordsAck).Rejected, 2)
	require.True(t, s.turn(id).ToolIncomplete)
}

func TestToolHistory_RejectedStartInLiveTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.refuse("tool_call", "true")
	items := []protocol.DurableRecord{tool(2, id, "A", "running"), update(3, id, "A", "failed"), tracked(ended(4, id, "completed"))}
	ack, err := s.records(s.machine.id, s.session, items...)
	require.NoError(t, err)
	require.Len(t, ack.(*protocol.RecordsAck).Rejected, 2)
	require.Equal(t, "completed", s.turn(id).Status)
	require.Equal(t, 4, s.lastSeq())
	require.Zero(t, s.Number("SELECT COUNT(*) FROM tool_call"))
}

func TestToolHistory_RejectedApprovalLinkInLiveTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.refuse("approval", "true")
	items := []protocol.DurableRecord{tracked(requested(2, id, "card")), tool(3, id, "A", "running"), linked(4, id, "card", "A"), tracked(ended(5, id, "completed"))}
	ack, err := s.records(s.machine.id, s.session, items...)
	require.NoError(t, err)
	require.Len(t, ack.(*protocol.RecordsAck).Rejected, 2)
	require.Equal(t, "completed", s.turn(id).Status)
	require.Equal(t, 5, s.lastSeq())
}

func TestToolHistory_TransactionalPublishRollback(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tool(2, id, "A", "running"), tracked(requested(3, id, "card")))
	before := len(s.recorder.Events())
	version := s.row().Revision
	s.Execute("CREATE FUNCTION late_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'late'; END $$")
	s.Execute("CREATE CONSTRAINT TRIGGER late_failure AFTER UPDATE ON session DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION late_failure()")
	ack, err := s.records(s.machine.id, s.session, update(4, id, "A", "failed"), tracked(ended(5, id, "failed")))
	require.Error(t, err)
	require.Nil(t, ack)
	require.Len(t, s.recorder.Events(), before)
	require.Equal(t, version, s.row().Revision)
	require.Equal(t, 3, s.lastSeq())
	require.Equal(t, "pending", s.approval("card").Status)
	require.Equal(t, []int{1, 0, 1}, s.segmentCounts())
}

func TestToolHistory_OldGapCannotAuthorizeANewOwner(t *testing.T) {
	for _, kind := range []string{"update", "link", "answer"} {
		t.Run(kind, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			previous := s.startTurn()
			prefix := 2
			_, err := s.recordBatch(s.machine.id, &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{tracked(ended(3, previous, "completed"))}})
			require.NoError(t, err)
			p, _ := s.said("new")
			id := p.TurnID
			s.report(track(4, id), tracked(record(5, id, "tool_tracking", protocol.ToolTrackingBody{Mode: "incomplete"})), tracked(requested(6, id, "card")))
			r := update(7, id, "missing", "failed")
			switch kind {
			case "link":
				r = linked(7, id, "card", "missing")
			case "answer":
				r = identified(answered(7, id, "card", "yes"), ids.New())
			}
			_, err = s.records(s.machine.id, s.session, r)
			require.ErrorIs(t, err, sessions.ErrRecordConflict)
			require.Equal(t, 6, s.lastSeq())
			require.Equal(t, "pending", s.approval("card").Status)
		})
	}
}

func TestToolHistory_RestoredPendingSuffix(t *testing.T) {
	for _, first := range []string{"message", "approval", "scope", "split", "other turn", "incomplete"} {
		t.Run(first, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			previous := s.startTurn()
			s.report(ended(1, previous, "completed"))
			started, _ := s.said("task")
			id := started.TurnID
			prefix := 3
			batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix}
			messageFirst := tracked(message(4, id, "message"))
			call := tool(5, id, "call", "succeeded")
			switch first {
			case "approval":
				batch.Records = []protocol.DurableRecord{tracked(requested(4, id, "card"))}
			case "scope":
				batch.Records = []protocol.DurableRecord{scope(4, id, "phase", "thread", "native"), bound(5, id, "call", "phase", "thread", "native", 1, "running")}
			case "message":
				batch.Records = []protocol.DurableRecord{messageFirst, call, tracked(ended(6, id, "completed"))}
			case "split":
				batch.Records = []protocol.DurableRecord{messageFirst}
			case "other turn":
				batch.Records = []protocol.DurableRecord{tracked(notice(4, previous))}
			case "incomplete":
				batch.Records = []protocol.DurableRecord{tracked(record(4, id, "tool_tracking", protocol.ToolTrackingBody{Mode: "incomplete"})), call}
			}
			ack, err := s.recordBatch(s.machine.id, batch)
			require.NoError(t, err)
			require.Empty(t, ack.(*protocol.RecordsAck).Rejected)
			if first == "split" || first == "other turn" {
				s.report(call)
			}
			require.True(t, s.turn(id).ToolIncomplete)
			require.Equal(t, "enabled", s.turn(id).ToolMode)
			if first == "approval" {
				require.NotNil(t, s.approval("card").SegmentID)
				require.Equal(t, 1, s.Number("SELECT awaiting FROM tool_segment"))
			} else {
				require.Equal(t, 1, s.Number("SELECT count(*) FROM tool_call"))
			}
		})
	}
}

func TestToolHistory_LostCommandWhenFirstReceiptBelongsToAnotherTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	previous := s.startTurn()
	s.report(ended(1, previous, "completed"))
	started, _ := s.said("task")
	id := started.TurnID
	s.report(track(2, id), tracked(requested(3, id, "card")))
	prefix := 4
	ack, err := s.recordBatch(s.machine.id, &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{tracked(notice(5, previous))}})
	require.NoError(t, err)
	require.Empty(t, ack.(*protocol.RecordsAck).Rejected)
	s.report(identified(answered(6, id, "card", "yes"), ids.New()))
	require.Equal(t, "answered", s.approval("card").Status)
	require.True(t, s.turn(id).ToolIncomplete)
	require.Equal(t, 1, s.Number("SELECT approved FROM tool_segment"))
}

func TestToolHistory_RefusalIdentifiesOnlyTheOriginalParent(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.refuse("tool_call", "true")
	s.rejected([]protocol.RecordRejection{{Seq: 2, Reason: "invalid_record"}}, tool(2, id, "A", "running"))
	s.heal("tool_call")
	s.reconnect()
	for _, r := range []protocol.DurableRecord{update(3, id, "B", "failed"), linked(3, id, "A", "B")} {
		_, err := s.records(s.machine.id, s.session, r)
		require.ErrorIs(t, err, sessions.ErrRecordConflict)
		require.Equal(t, 2, s.lastSeq())
	}
	s.report(tracked(requested(3, id, "card")))
	s.rejected([]protocol.RecordRejection{{Seq: 4, Reason: "invalid_record"}, {Seq: 5, Reason: "invalid_record"}},
		linked(4, id, "card", "A"), update(5, id, "A", "failed"))
	require.Nil(t, s.approval("card").CallKey)
	require.Equal(t, 1, s.Number("SELECT count(*) FROM record_receipt WHERE octet_length(rejected_parent) = 32"))
	require.Zero(t, s.Number("SELECT count(*) FROM tool_call"))
}

func TestToolHistory_LostScopeHasVisibleGap(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	prefix := 2
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{bound(3, id, "A", "phase", "thread", "native", 1, "succeeded"), tracked(ended(4, id, "completed"))}}
	for range 2 {
		_, err := s.recordBatch(s.machine.id, batch)
		require.ErrorIs(t, err, sessions.ErrRecordConflict)
		require.Equal(t, 1, s.lastSeq())
		require.Zero(t, s.Number("SELECT count(*) FROM tool_scope"))
		require.Zero(t, s.Number("SELECT count(*) FROM tool_call"))
	}
	require.True(t, s.turn(id).ToolIncomplete)
}

func TestToolHistory_SecondStageMissingIdentity(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(scope(2, id, "phase", "thread", "native"), bound(3, id, "a", "phase", "thread", "native", 1, "running"), bound(4, id, "b", "phase", "thread", "", 1, "running"))
	c := bound(5, id, "b", "phase", "thread", "native", 2, "failed")
	c.Kind = "tool_update"
	s.report(c)
	require.Equal(t, 2, s.Number("SELECT count(*) FROM tool_call WHERE ref_state='conflict'"))
	require.Equal(t, []int{2, 1, 1}, s.segmentCounts())
}

func TestToolHistory_NoGapFromCurrentTrackingPrefix(t *testing.T) {
	s := newSite(t, sessions.Options{})
	p, _ := s.said("one")
	id := p.TurnID
	prefix := 2
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{track(3, id), tracked(requested(4, id, "card"))}}
	_, err := s.recordBatch(s.machine.id, batch)
	require.NoError(t, err)
	_, err = s.records(s.machine.id, s.session, update(5, id, "unknown", "failed"))
	require.ErrorIs(t, err, sessions.ErrRecordConflict)
}

func TestToolHistory_ApprovalOldGapAtCard(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	prefix := 3
	batch := &protocol.Records{Type: "records", SessionID: s.session, ConfirmedSeq: &prefix, Records: []protocol.DurableRecord{tracked(requested(4, id, "card"))}}
	_, err := s.recordBatch(s.machine.id, batch)
	require.NoError(t, err)
	_, err = s.records(s.machine.id, s.session, identified(answered(5, id, "card", "yes"), ids.New()))
	require.ErrorIs(t, err, sessions.ErrRecordConflict)
	require.Equal(t, "pending", s.approval("card").Status)
}

func TestToolHistory_SameActionStaleData(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	r := bound(3, id, "a", "phase", "thread", "native", 2, "succeeded")
	var body protocol.ToolCallBody
	require.NoError(t, json.Unmarshal(r.Body, &body))
	body.Summary.Action = "read_file"
	body.Summary.Path = ptr(protocol.ToolPath("file"))
	var err error
	r.Body, err = protocol.Marshal(body)
	require.NoError(t, err)
	s.report(scope(2, id, "phase", "thread", "native"), r)
	body.Ref.BindingVersion = 1
	body.Ref.NativeTurnID = nil
	body.Ref.State = "pending"
	body.Summary.Path = nil
	s.report(tracked(record(4, id, "tool_update", body)))
	require.Equal(t, "file", s.Text("SELECT coalesce(path,'') FROM tool_call"))
}

func TestToolHistory_ReservedLinkRefreshesExistingCall(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tool(2, id, "call", "running"), tracked(message(3, id, "next")))
	card := tracked(requested(4, id, "approval"))
	card.CallKey = ptr("call")
	s.report(card)
	assert.Equal(t, ptr("call"), s.approval("approval").CallKey)
	assert.Equal(t, 3, s.Number("SELECT revision FROM tool_call WHERE call_key='call'"))
	assert.Equal(t, 3, s.Number("SELECT revision FROM tool_segment WHERE calls=1"))
	s.report(card)
	assert.EqualValues(t, 3, s.row().Revision)
}
