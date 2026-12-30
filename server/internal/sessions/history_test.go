//go:build integration

package sessions_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// V04, web/src/session/history-cases.ts. Seed the original record numbers
// directly, independently of the order in which the writer allocates them.
func (s *site) historyInput() string {
	s.t.Helper()
	turn := s.startTurn()
	s.Execute(`UPDATE turn SET status='awaiting_approval', tool_mode='enabled',revision=8`)
	s.Execute(`UPDATE session SET revision=8`)
	s.Execute(`INSERT INTO record(session_id,turn_id,native_id,at,kind,body,body_size,revision)
        SELECT $1,$2,CASE WHEN i IN (3,5,7) THEN 'm'||i END,now(),
            CASE WHEN i=1 THEN 'user_message' WHEN i IN (3,5,7) THEN 'agent_message'
                 WHEN i IN (12,13,109) THEN 'approval_requested' WHEN i=200 THEN 'notice' ELSE 'tool_call' END,
            CASE WHEN i IN (1,3,5,7) THEN '{"text":"test"}'::jsonb
                 WHEN i=200 THEN '{"code":"adapter_exited","message":"test"}'::jsonb
                 ELSE '{}'::jsonb END, 2, 8
        FROM generate_series(1,300) i ORDER BY i`, s.session, turn)
	s.Execute(`DELETE FROM record WHERE id IN (8,9)`)
	s.Execute(`INSERT INTO tool_segment(session_id,turn_id,segment_id,after_record_id,closed_at_record_id,
        calls,running,cancelled,unknown,approvals,rejected,awaiting,revision)
        VALUES ($1,$2,2,NULL,3,1,1,0,0,0,0,0,8),($1,$2,4,3,5,1,1,0,0,0,0,0,8),
               ($1,$2,6,5,7,1,0,0,0,0,0,0,8),($1,$2,10,7,NULL,287,1,1,1,3,1,2,8)`, s.session, turn)
	s.Execute(`INSERT INTO tool_call(record_id,session_id,turn_id,segment_id,call_key,action,status,last_seq,revision)
        SELECT id,session_id,turn_id,least(10,id),'c'||id,'run_command',
           CASE WHEN id IN (2,4,10) THEN 'running' WHEN id=299 THEN 'cancelled'
                WHEN id=300 THEN 'unknown' ELSE 'succeeded' END,id,8
        FROM record WHERE kind='tool_call'`)
	for i, card := range map[int]string{12: "earlier", 13: "first", 109: "target"} {
		s.Execute(`UPDATE record SET body=$2,body_size=$3 WHERE id=$1`, i, requested(i, turn, card).Body, len(requested(i, turn, card).Body))
		s.Execute(`INSERT INTO approval(record_id,session_id,turn_id,approval_id,status,segment_id,call_key,option_id,resolved_at,revision)
            VALUES ($1,$2,$3,$4,CASE WHEN $1::bigint=12 THEN 'answered' ELSE 'pending' END,10,
            CASE WHEN $1::bigint=109 THEN 'c6' ELSE 'c10' END,
            CASE WHEN $1::bigint=12 THEN 'no' END,CASE WHEN $1::bigint=12 THEN now() END,8)`, i, s.session, turn, card)
	}
	return turn
}

func (s *site) history() protocol.HistoryPage {
	s.t.Helper()
	return testutil.Decode[protocol.HistoryPage](s.t, s.Send("GET", s.path("/records?view=2"), ""))
}

func historyGet[T any](s *site, epoch protocol.ToolIdentifier, path, params string) T {
	s.t.Helper()
	return testutil.Decode[T](s.t, s.Send("GET", s.path(path+"?view=2&epoch="+string(epoch)+params), ""))
}

const members10 = "/segments/10/records"

func TestHistory(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.historyInput()
	main := s.history()
	require.Equal(t, 2, main.View)
	require.NotEmpty(t, main.Epoch)
	require.Equal(t, protocol.Revision("8"), main.Revision)
	require.Len(t, main.Records, 9)
	for i, id := range []int{1, 2, 3, 4, 5, 6, 7, 10, 200} {
		assert.Equal(t, fmt.Sprint(id), string(main.Records[i].RecordID))
	}
	assert.Equal(t, "segment", main.Records[7].Kind)
	assert.Equal(t, "notice", main.Records[8].Kind)
	assert.Empty(t, main.Segments)
	require.Len(t, main.Turns, 1)
	assert.Equal(t, turn, main.Turns[0].TurnID)
	assert.Equal(t, protocol.TurnOutcomeCoverageComplete, main.Turns[0].Body.Coverage)
	assert.NotContains(t, encoded(main), "target")

	page := historyGet[protocol.SegmentPage](s, main.Epoch, members10, "")
	require.Len(t, page.Records, 200)
	assert.Equal(t, protocol.SegmentSummary{
		LastRecordID: "300", Calls: 287, Running: 1, Succeeded: 284, Cancelled: 1, Unknown: 1, Approvals: 3, Pending: 2, Refused: 1,
	}, page.Segment.Body)
	for i, r := range page.Records {
		n := i + 10
		if n >= 200 {
			n++
		}
		assert.Equal(t, fmt.Sprint(n), string(r.RecordID))
	}
	assert.False(t, page.Page.HasBefore)
	assert.True(t, page.Page.HasAfter)
	assert.Equal(t, "210", string(*page.Page.Last))
	tail := historyGet[protocol.SegmentPage](s, main.Epoch, members10, "&after=210")
	assert.Equal(t, page.Segment, tail.Segment)
	assert.Len(t, tail.Records, 90)
	assert.False(t, tail.Page.HasAfter)
	assert.True(t, tail.Page.HasBefore)
	prev := historyGet[protocol.SegmentPage](s, main.Epoch, members10, "&before=211")
	assert.Equal(t, page, prev)
	cards := historyGet[protocol.PendingPage](s, main.Epoch, "/approvals/pending", "")
	require.Len(t, cards.Records, 2)
	assert.Equal(t, "first", cards.Records[0].Body.ApprovalID)
	target := cards.Records[1]
	assert.Equal(t, "target", target.Body.ApprovalID)
	require.NotNil(t, target.Call)
	assert.Equal(t, protocol.ToolLocation{CallKey: "c6", RecordID: "6", SegmentID: "6"}, *target.Call)
	require.Equal(t, protocol.PositiveLong("109"), target.RecordID)
	require.Equal(t, protocol.PositiveLong("10"), *target.SegmentID)
	call := historyGet[protocol.SegmentPage](s, main.Epoch, "/segments/6/records", "&around=6")
	require.Len(t, call.Records, 1)
	var overview protocol.ToolOverview
	require.NoError(t, json.Unmarshal(call.Records[0].Body, &overview))
	assert.Equal(t, []protocol.ApprovalLocation{{ApprovalID: "target", RecordID: "109", SegmentID: "10"}}, overview.Approvals)
	overlap := historyGet[protocol.HistoryPage](s, main.Epoch, "/records", "&after=10")
	require.Len(t, overlap.Records, 1)
	require.Len(t, overlap.Segments, 1)
	assert.Equal(t, page.Segment, overlap.Segments[0])
	assert.Equal(t, "200", string(*overlap.Page.First))
	assert.Equal(t, "200", string(*overlap.Page.Last))
	assert.False(t, overlap.Page.HasAfter)
	assert.True(t, overlap.Page.HasBefore)
}

func TestHistory_OnlyOneSnapshot(t *testing.T) {
	pool := testutil.NewDB(t)
	trace := &historyTrace{}
	config := pool.Config()
	config.ConnConfig.Tracer = trace
	traced, err := pgxpool.NewWithConfig(t.Context(), config)
	require.NoError(t, err)
	t.Cleanup(traced.Close)
	s := newSiteOn(t, pool, traced, sessions.Options{})
	s.historyInput()
	epoch := s.history().Epoch
	trace.onRead = func() {
		s.Execute(`WITH stamp AS (UPDATE session SET revision=9),
            changed AS (UPDATE tool_call SET status='failed',revision=9 WHERE record_id=10)
            UPDATE tool_segment SET failed=1,running=0,revision=9 WHERE segment_id=10`)
	}
	before := historyGet[protocol.SegmentPage](s, epoch, members10, "")
	require.Nil(t, trace.onRead)
	assert.Equal(t, "8", string(before.Revision))
	assert.Zero(t, before.Segment.Body.Failed)
	assert.Contains(t, string(before.Records[0].Body), `"status":"running"`)
	after := historyGet[protocol.SegmentPage](s, epoch, members10, "")
	assert.Equal(t, "9", string(after.Revision))
	assert.Equal(t, 1, after.Segment.Body.Failed)
	assert.Contains(t, string(after.Records[0].Body), `"status":"failed"`)
}

type historyTrace struct{ onRead func() }

func (h *historyTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, q pgx.TraceQueryStartData) context.Context {
	// Inject a real, committed write after the first read and before
	// assembling the page. The writer uses a different connection.
	if h.onRead != nil && strings.Contains(q.SQL, "-- name: GetSession :") {
		return context.WithValue(ctx, h, true)
	}
	return ctx
}
func (h *historyTrace) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	if h.onRead != nil && ctx.Value(h) == true {
		h.onRead()
		h.onRead = nil
	}
}

func TestHistory_BoundToViewSessionAndEpoch(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.historyInput()
	epoch := s.history().Epoch
	other := s.addSession(s.machine.id)
	query := "?view=2&epoch=" + string(epoch)
	for _, path := range []string{
		"/records?view=2&before=1", "/records?view=2&epoch=old", "/records" + query + "&before=1&after=2",
		"/records" + query + "&around=10&around=10", "/records" + query + "&after=01", "/records" + query + "&before=9223372036854775808",
		"/records" + query + "&after=0", "/records" + query + "&around=123", "/records" + query + "&v=2",
		members10, members10 + "?view=2", members10 + query + "&around=6", "/segments/01/records" + query,
		"/approvals/pending?view=2", "/approvals/pending" + query + "&around=12",
		"/timeline/changes" + query, "/timeline/changes" + query + "&after=9", "/timeline/changes" + query + "&after=0&upper=1",
		"/timeline/changes" + query + "&after=0&upper=8&next=" + url.QueryEscape(`{"revision":"7","kind":"segment","recordId":"12"}`),
		"/timeline/changes" + query + "&after=0&upper=8&next=" + url.QueryEscape(`{"revision":"0","kind":"segment","recordId":"10"}`),
	} {
		res := s.Send("GET", s.path(path), "")
		testutil.RequireError(t, res, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
	}
	for _, path := range []string{members10 + query, "/records" + query + "&around=10", "/records" + query + "&before=200"} {
		res := s.Send("GET", "/sessions/"+other+path, "")
		testutil.RequireError(t, res, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
	}
}

func TestHistory_AroundAndPendingHaveTheirOwnWindows(t *testing.T) {
	s := newSite(t, sessions.Options{HistoryRecords: 1})
	s.historyInput()
	main := s.history()
	require.Len(t, main.Records, 1)
	require.Len(t, main.Segments, 1)
	assert.Equal(t, protocol.PositiveLong("200"), *main.Page.First)
	assert.Equal(t, protocol.PositiveLong("10"), main.Segments[0].RecordID)
	first := historyGet[protocol.PendingPage](s, main.Epoch, "/approvals/pending", "")
	require.Len(t, first.Records, 1)
	assert.True(t, first.Page.HasAfter)
	assert.False(t, first.Page.HasBefore)
	assert.Equal(t, protocol.PositiveLong("13"), first.Records[0].RecordID)
	card := historyGet[protocol.PendingPage](s, main.Epoch, "/approvals/pending", "&after=13")
	require.Len(t, card.Records, 1)
	assert.Equal(t, "target", card.Records[0].Body.ApprovalID)
	assert.Equal(t, first, historyGet[protocol.PendingPage](s, main.Epoch, "/approvals/pending", "&before=109"))
	assert.Equal(t, card, historyGet[protocol.PendingPage](s, main.Epoch, "/approvals/pending", "&around=109"))
	located := historyGet[protocol.SegmentPage](s, main.Epoch, members10, "&around=109")
	require.Len(t, located.Records, 1)
	assert.Equal(t, protocol.PositiveLong("109"), located.Records[0].RecordID)
	assert.True(t, located.Page.HasBefore)
	assert.True(t, located.Page.HasAfter)
	main = historyGet[protocol.HistoryPage](s, main.Epoch, "/records", "&around=10")
	assert.Equal(t, protocol.PositiveLong("10"), main.Records[0].RecordID)
	assert.Empty(t, main.Segments)
}

func TestHistory_ChangesFixAnUpperBoundEvenWhenAnObjectMoves(t *testing.T) {
	s := newSite(t, sessions.Options{HistoryRecords: 1})
	turn := s.historyInput()
	main := s.history()
	s.Execute(`UPDATE tool_call SET status='failed',revision=9 WHERE record_id IN (2,4)`)
	s.Execute(`UPDATE tool_segment SET failed=1,running=0,revision=9 WHERE segment_id IN (2,4)`)
	s.Execute(`UPDATE turn SET revision=9`)
	s.Execute(`UPDATE tool_call SET history='input_output',revision=10 WHERE record_id=6`)
	s.Execute(`UPDATE tool_segment SET revision=10 WHERE segment_id=6`)
	s.Execute(`UPDATE tool_call SET status='succeeded',revision=11 WHERE record_id=10`)
	s.Execute(`UPDATE tool_segment SET running=0,revision=11 WHERE segment_id=10`)
	s.Execute(`UPDATE session SET revision=11`)
	member := historyGet[protocol.SegmentPage](s, main.Epoch, members10, "")
	require.Equal(t, "11", string(member.Revision))
	assert.Contains(t, string(member.Records[0].Body), `"status":"succeeded"`)
	query := "&after=8"
	var got []string
	for i := 0; i < 10; i++ {
		p := historyGet[protocol.ChangesPage](s, main.Epoch, "/timeline/changes", query)
		assert.Equal(t, "11", string(p.Upper))
		require.Len(t, p.Changes, 1)
		c := p.Changes[0]
		assert.Equal(t, turn, c.TurnID)
		got = append(got, fmt.Sprintf("%s:%s:%s", c.Revision, c.Kind, c.RecordID))
		if i == 0 {
			assert.Equal(t, "11", string(p.Revision))
			s.Execute(`INSERT INTO record(session_id,turn_id,kind,native_id,body,body_size,revision,at)
                VALUES ($1,$2,'agent_message','m301','{"text":"conclusion"}',21,12,now())`, s.session, turn)
			s.Execute(`UPDATE tool_segment SET revision=12,closed_at_record_id=301 WHERE segment_id=10`)
			s.Execute(`UPDATE session SET revision=12`)
		} else {
			assert.Equal(t, "12", string(p.Revision))
		}
		if p.Next == nil {
			break
		}
		assert.Equal(t, c.Revision, p.Next.Revision)
		query = "&after=8&upper=11&next=" + url.QueryEscape(encoded(p.Next))
	}
	assert.Equal(t, []string{"9:segment:2", "9:segment:4", "9:turn:", "10:segment:6"}, got)
	after := historyGet[protocol.ChangesPage](s, main.Epoch, "/timeline/changes", "&after=11")
	assert.Equal(t, "12", string(after.Upper))
	require.Len(t, after.Changes, 1)
	assert.Equal(t, "301", string(after.Changes[0].RecordID))
	require.NotNil(t, after.Next)
	after = historyGet[protocol.ChangesPage](s, main.Epoch, "/timeline/changes", "&after=11&upper=12&next="+url.QueryEscape(encoded(after.Next)))
	require.Len(t, after.Changes, 1)
	assert.Equal(t, "10", string(after.Changes[0].RecordID))
	assert.Contains(t, string(after.Changes[0].Body), `"closedBy":"301"`)
	assert.Nil(t, after.Next)
}

func TestHistory_OutcomesUseTheWholeTurn(t *testing.T) {
	s := newSite(t, sessions.Options{HistoryRecords: 1})
	turn := s.historyInput()
	s.Execute(`UPDATE approval SET status='answered',option_id='yes',resolved_at=now() WHERE status='pending'`)
	s.Execute(`UPDATE turn SET status='cancelled',ended_at=now()`)
	s.Execute(`INSERT INTO record(session_id,turn_id,kind,native_id,at,body,body_size,revision) VALUES
        ($1,$2,'agent_message','m301',now(),'{"text":"done"}',15,11),
        ($1,$2,'turn_end',NULL,now(),'{"reason":"cancelled"}',22,11)`, s.session, turn)
	next := s.startTurn()
	s.Execute(`UPDATE turn SET status='completed',ended_at=now() WHERE id=$1`, next)
	s.Execute(`INSERT INTO record(session_id,turn_id,kind,native_id,at,body,body_size,revision) VALUES
        ($1,$2,'user_message',NULL,now(),'{"text":"start"}',16,12),
        ($1,$2,'agent_message','m304',now(),'{"text":"note"}',15,12),
        ($1,$2,'agent_message','m305',now(),'{"text":"result"}',17,12),
        ($1,$2,'turn_end',NULL,now(),'{"reason":"completed"}',22,12),
        ($1,$2,'agent_message','m307',now(),'{"text":"late"}',15,12)`, s.session, next)
	s.Execute(`UPDATE session SET revision=12`)
	epoch := s.history().Epoch
	for _, id := range []int{302, 1, 301, 304, 305, 306, 307} {
		p := historyGet[protocol.HistoryPage](s, epoch, "/records", fmt.Sprint("&around=", id))
		require.Len(t, p.Turns, 1)
		body := p.Turns[0].Body
		assert.Nil(t, body.RejectedApprovalID)
		if id < 303 {
			assert.Nil(t, body.FinalRecordID)
		} else {
			assert.Equal(t, ptr(protocol.PositiveLong("305")), body.FinalRecordID)
			assert.Equal(t, protocol.TurnOutcomeCoverageLegacy, body.Coverage)
		}
	}
	s.Execute(`UPDATE approval SET option_id='no' WHERE record_id=109`)
	p := historyGet[protocol.HistoryPage](s, epoch, "/records", "&around=1")
	require.Len(t, p.Turns, 1)
	assert.Equal(t, ptr("target"), p.Turns[0].Body.RejectedApprovalID)
}

func TestHistory_ByteLimitIncludesTheEntireEnvelope(t *testing.T) {
	s := newSite(t, sessions.Options{HistoryBytes: 68000})
	s.historyInput()
	epoch := s.history().Epoch
	first := historyGet[protocol.SegmentPage](s, epoch, members10, "")
	require.Len(t, first.Records, 200)
	s.Execute(`UPDATE record SET body=jsonb_set(body,'{detail,command}',to_jsonb(repeat('x',34000))) WHERE id=109`)
	after := ""
	var got []string
	for range 10 {
		res := s.Send("GET", s.path(members10+"?view=2&epoch="+string(epoch)+after), "")
		p := testutil.Decode[protocol.SegmentPage](t, res)
		require.LessOrEqual(t, res.Body.Len(), 68000)
		if after == "" {
			require.Less(t, len(p.Records), 200)
		}
		for _, r := range p.Records {
			got = append(got, string(r.RecordID))
			if r.RecordID == "210" {
				break
			}
		}
		if got[len(got)-1] == "210" {
			break
		}
		require.True(t, p.Page.HasAfter)
		after = "&after=" + string(*p.Page.Last)
	}
	require.Len(t, got, 200)
	for i, id := range got {
		n := i + 10
		if n >= 200 {
			n++
		}
		assert.Equal(t, fmt.Sprint(n), id)
	}
	s.Execute(`UPDATE record SET body=jsonb_set(body,'{detail,command}',to_jsonb(repeat('x',75000))) WHERE id=109`)
	large := historyGet[protocol.SegmentPage](s, epoch, members10, "&around=109")
	require.Len(t, large.Records, 1)
	assert.Equal(t, "109", string(large.Records[0].RecordID))
	assert.True(t, large.Page.HasAfter)
	assert.True(t, large.Page.HasBefore)
}

func TestHistory_LargeCards(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	for i := 1; i <= 10; i++ {
		card := fmt.Sprintf("n%d", i)
		body := requested(i, turn, card).Body
		s.Execute(`WITH data AS (
            SELECT jsonb_set($1::jsonb,'{detail,command}',to_jsonb(repeat('x',1048296))) AS body
        ), inserted AS (
            INSERT INTO record(session_id,turn_id,kind,body,body_size,at)
            SELECT $2,$3,'approval_requested',body,octet_length(body::text),now() FROM data RETURNING id
        )
        INSERT INTO approval(record_id,session_id,turn_id,approval_id,status)
        SELECT id,$2,$3,$4,'pending' FROM inserted`, body, s.session, turn, card)
	}
	s.Execute(`UPDATE turn SET status='awaiting_approval'`)
	require.Less(t, s.Number(`SELECT max(body_size) FROM record`), mib)
	main := s.Send("GET", s.path("/records?view=2"), "")
	p := testutil.Decode[protocol.HistoryPage](t, main)
	assert.LessOrEqual(t, main.Body.Len(), 8*mib)
	require.Len(t, p.Records, 7)
	assert.True(t, p.Page.HasBefore)
	assert.Equal(t, protocol.PositiveLong("4"), *p.Page.First)
}

func TestHistory_PositionsRemainDecimalStrings(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.Execute(`ALTER TABLE record ALTER COLUMN id RESTART WITH 9007199254740993`)
	s.Execute(`UPDATE session SET revision=9007199254740994`)
	s.Execute(`INSERT INTO record(session_id,turn_id,kind,body,body_size,at,revision)
        SELECT $1,$2,'user_message','{"text":"start"}',16,now(),i
        FROM generate_series(9007199254740993,9007199254740994) i`, s.session, turn)
	first := s.history()
	assert.Equal(t, "9007199254740994", string(first.Revision))
	assert.Equal(t, "9007199254740993", string(*first.Page.First))
	assert.Equal(t, "9007199254740994", string(*first.Page.Last))
	tail := historyGet[protocol.HistoryPage](s, first.Epoch, "/records", "&after=9007199254740993")
	require.Len(t, tail.Records, 1)
	assert.Equal(t, "9007199254740994", string(tail.Records[0].RecordID))
	changes := historyGet[protocol.ChangesPage](s, first.Epoch, "/timeline/changes", "&after=9007199254740993")
	require.Len(t, changes.Changes, 1)
	assert.Equal(t, "9007199254740994", string(changes.Changes[0].RecordID))
}

func TestHistory_CrossPageLinkRefreshesBothSides(t *testing.T) {
	for _, reserved := range []bool{false, true} {
		t.Run(fmt.Sprint("reserved=", reserved), func(t *testing.T) {
			s := newSite(t, sessions.Options{HistoryRecords: 1})
			turn := s.tracking()
			s.report(tool(2, turn, "one", "running"), tracked(message(3, turn, "m")))
			card := tracked(requested(4, turn, "a"))
			if reserved {
				card.CallKey = ptr("one")
			} else {
				s.report(card)
			}
			before := s.history()
			first := s.Text("SELECT record_id::text FROM tool_call WHERE call_key='one'")
			path := "/segments/" + first + "/records"
			old := historyGet[protocol.SegmentPage](s, before.Epoch, path, "")
			require.Len(t, old.Records, 1)
			require.Contains(t, string(old.Records[0].Body), `"approvals":[]`)
			if reserved {
				s.report(card)
			} else {
				s.report(linked(5, turn, "a", "one"))
			}
			cursor := "&after=" + string(before.Revision)
			var changed []string
			for range 10 {
				page := historyGet[protocol.ChangesPage](s, before.Epoch, "/timeline/changes", cursor)
				require.Len(t, page.Changes, 1)
				if page.Changes[0].Kind == "segment" {
					changed = append(changed, string(page.Changes[0].RecordID))
				}
				if page.Next == nil {
					break
				}
				cursor = "&after=" + string(before.Revision) + "&upper=" + string(page.Upper) + "&next=" + url.QueryEscape(encoded(page.Next))
			}
			assert.Equal(t, []string{first, s.Text("SELECT record_id::text FROM approval WHERE approval_id='a'")}, changed)
			current := historyGet[protocol.SegmentPage](s, before.Epoch, path, "")
			require.Len(t, current.Records, 1)
			assert.NotEqual(t, old.Segment.Revision, current.Segment.Revision)
			assert.NotEqual(t, old.Records[0].Revision, current.Records[0].Revision)
			assert.Contains(t, string(current.Records[0].Body), `"approvalId":"a"`)
			pending := historyGet[protocol.PendingPage](s, before.Epoch, "/approvals/pending", "")
			require.Len(t, pending.Records, 1)
			require.NotNil(t, pending.Records[0].Call)
			assert.Equal(t, protocol.PositiveLong(first), pending.Records[0].Call.RecordID)
		})
	}
}

func TestHistory_AnEarlyEndWaitsForDeliveryEvidence(t *testing.T) {
	for _, tc := range []struct {
		result protocol.ErrorCode
		want   protocol.TurnOutcomeCoverage
	}{
		{protocol.ErrorCodeNoTurnInProgress, "unstarted"},
		{protocol.ErrorCodeCommandResultUnknown, "incomplete"},
		{"", "incomplete"},
	} {
		t.Run(string(tc.want)+"_"+string(tc.result), func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			s.sessions.TrackNewTools()
			prompt, _ := s.said("go")
			s.report(tracked(ended(1, prompt.TurnID, "interrupted")))
			before := s.history()
			require.Len(t, before.Turns, 1)
			require.Equal(t, protocol.TurnOutcomeCoveragePending, before.Turns[0].Body.Coverage)
			if tc.result == "" {
				s.done(prompt.CommandID, `{"nativeSessionId":"n1"}`)
			} else {
				s.fail(prompt.CommandID, because(tc.result))
			}
			after := s.history()
			require.Len(t, after.Turns, 1)
			assert.Equal(t, tc.want, after.Turns[0].Body.Coverage)
			assert.NotEqual(t, before.Revision, after.Revision)
			changes := historyGet[protocol.ChangesPage](s, before.Epoch, "/timeline/changes", "&after="+string(before.Revision))
			require.Len(t, changes.Changes, 1)
			row := changes.Changes[0]
			assert.Equal(t, "turn", row.Kind)
			assert.Equal(t, prompt.TurnID, row.TurnID)
			assert.Equal(t, after.Revision, row.Revision)
			assert.JSONEq(t, encoded(after.Turns[0].Body), string(row.Body))
		})
	}
}

func TestHistory_OnlyVerifiedPublicFields(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(scope(2, id, "private_scope", "private_thread", "private_turn"), bound(3, id, "one", "private_scope", "private_thread", "private_turn", 1, "succeeded"))
	segment := s.Text("SELECT segment_id::text FROM tool_segment")
	s.Execute(`UPDATE record SET body='{"private":"marker"}',native_id='private_value' WHERE kind='tool_call'`)
	main := s.history()
	require.Len(t, main.Records, 1)
	assert.NotContains(t, encoded(main), "private")
	page := historyGet[protocol.SegmentPage](s, main.Epoch, "/segments/"+segment+"/records", "")
	require.Len(t, page.Records, 1)
	assert.NotContains(t, encoded(page), "private")
	assert.NotContains(t, encoded(page), "itemId")
	assert.Contains(t, string(page.Records[0].Body), `"availability":"available"`)
	s.Execute(`UPDATE tool_call SET ref_state='conflict' WHERE call_key='one'`)
	page = historyGet[protocol.SegmentPage](s, main.Epoch, "/segments/"+segment+"/records", "")
	require.Len(t, page.Records, 1)
	assert.Contains(t, string(page.Records[0].Body), `"availability":"ambiguous"`)
}

func TestHistory_ManyApprovalLocationsKeepAllCardsReachable(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tool(2, id, "call", "running"))
	segment := s.Text("SELECT segment_id::text FROM tool_segment")
	for i := 0; i < 2; i++ {
		key := fmt.Sprint(i) + strings.Repeat("x", 600000)
		r := tracked(requested(i+3, id, key))
		r.CallKey = ptr("call")
		s.report(r)
	}
	epoch := s.history().Epoch
	page := historyGet[protocol.SegmentPage](s, epoch, "/segments/"+segment+"/records", "")
	require.NotEmpty(t, page.Records)
	var index struct {
		ApprovalCount int                         `json:"approvalCount"`
		Approvals     []protocol.ApprovalLocation `json:"approvals"`
	}
	require.NoError(t, json.Unmarshal(page.Records[0].Body, &index))
	assert.Equal(t, 2, index.ApprovalCount)
	assert.Equal(t, 1, len(index.Approvals))
	assert.Less(t, len(page.Records[0].Body), mib)
	pending := historyGet[protocol.PendingPage](s, epoch, "/approvals/pending", "")
	require.Equal(t, 2, len(pending.Records))
	for i, p := range pending.Records {
		require.NotNil(t, p.Call)
		assert.Equal(t, "call", string(p.Call.CallKey))
		assert.True(t, strings.HasPrefix(p.Body.ApprovalID, fmt.Sprint(i)))
	}
}

func TestHistory_PaginateManyShortLists(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.historyInput()
	s.Execute(`UPDATE record SET body=jsonb_set(body,'{detail,notes}',to_jsonb(array_fill('line'::text,ARRAY[6000]))) WHERE id IN (13,109)`)
	epoch := s.history().Epoch
	first := historyGet[protocol.PendingPage](s, epoch, "/approvals/pending", "")
	require.Equal(t, 1, len(first.Records))
	assert.True(t, first.Page.HasAfter)
	second := historyGet[protocol.PendingPage](s, epoch, "/approvals/pending", "&after=13")
	require.Equal(t, 1, len(second.Records))
	assert.False(t, second.Page.HasAfter)
	assert.Equal(t, "target", second.Records[0].Body.ApprovalID)
	assert.Equal(t, 6000, len(second.Records[0].Body.Detail.Notes))
}

func TestHistory_CursorFieldsAreUnambiguous(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.historyInput()
	epoch := s.history().Epoch
	for _, cursor := range []string{
		`{"revision":"8","kind":"segment","recordId":"12","recordId":"10"}`,
		`{"revision":"8","kind":"segment","recordId":"10","turnId":"other"}`,
		`{"revision":"8","kind":"segment","RecordID":"10"}`,
		`{"revision":"8","kind":"turn"}`,
		`{"revision":8,"kind":"segment","recordId":"10"}`,
		`{"revision":"8","kind":"segment","recordId":"10"}{}`,
		`{"rev\u0069sion":"7","revision":"8","kind":"segment","recordId":"10"}`,
	} {
		res := s.Send("GET", s.path("/timeline/changes?view=2&epoch="+string(epoch)+"&after=0&upper=8&next="+url.QueryEscape(cursor)), "")
		testutil.RequireError(t, res, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
	}
}

func TestHistory_PendingCursorCanOutliveItsClaim(t *testing.T) {
	s := newSite(t, sessions.Options{HistoryRecords: 1})
	s.historyInput()
	epoch := s.history().Epoch
	claim := s.answer("first", "yes")
	first := historyGet[protocol.PendingPage](s, epoch, "/approvals/pending", "")
	require.Len(t, first.Records, 1)
	assert.Equal(t, ptr(protocol.ToolIdentifier(claim)), first.Records[0].AnswerCommandID)
	s.report(identified(answered(1, first.Records[0].TurnID, "first", "yes"), claim))
	second := historyGet[protocol.PendingPage](s, epoch, "/approvals/pending", "&after=13")
	require.Len(t, second.Records, 1)
	assert.Equal(t, "target", second.Records[0].Body.ApprovalID)
	assert.Nil(t, second.Records[0].AnswerCommandID)
	assert.False(t, second.Page.HasBefore)
}

func TestHistory_EmptyWindows(t *testing.T) {
	s := newSite(t, sessions.Options{})
	empty := s.history()
	assert.Empty(t, empty.Records)
	assert.Empty(t, empty.Segments)
	assert.Empty(t, empty.Turns)
	assert.Nil(t, empty.Page.First)
	assert.Nil(t, empty.Page.Last)
	assert.False(t, empty.Page.HasBefore)
	assert.False(t, empty.Page.HasAfter)
	pending := historyGet[protocol.PendingPage](s, empty.Epoch, "/approvals/pending", "")
	assert.Empty(t, pending.Records)
	changes := historyGet[protocol.ChangesPage](s, empty.Epoch, "/timeline/changes", "&after=0")
	assert.Nil(t, changes.Next)
	assert.Equal(t, protocol.Revision("0"), changes.Upper)
	assert.Empty(t, changes.Changes)
	s.historyInput()
	tail := historyGet[protocol.SegmentPage](s, empty.Epoch, members10, "&after=300")
	assert.Empty(t, tail.Records)
	assert.Equal(t, 287, tail.Segment.Body.Calls)
	assert.True(t, tail.Page.HasBefore)
	assert.False(t, tail.Page.HasAfter)
}

func TestHistory_MaximalLegacyCardKeepsItsTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	body := protocol.ApprovalRequestedBody{ApprovalID: "big", ToolKind: "execute", Title: "test", Options: []protocol.ApprovalOption{
		{OptionID: "yes", Kind: "allow_once", Label: "go"},
	}}
	for range 9998 {
		body.Detail.Notes = append(body.Detail.Notes, "x")
	}
	s.report(record(1, turn, "approval_requested", body))
	p := s.history()
	require.Len(t, p.Turns, 1)
	require.Len(t, p.Records, 1)
	var approval protocol.ApprovalBody
	require.NoError(t, json.Unmarshal(p.Records[0].Body, &approval))
	assert.Len(t, approval.Detail.Notes, 9998)
	assert.Len(t, approval.Options, 1)
}

func TestHistory_AllMembersThroughNarrowWindows(t *testing.T) {
	s := newSite(t, sessions.Options{HistoryRecords: 5, HistoryBytes: 1200})
	s.historyInput()
	e := s.history().Epoch
	for _, back := range []bool{false, true} {
		query := ""
		want := 10
		if back {
			query = "&around=300"
			want = 300
		}
		for pageNo := 0; pageNo < 301; pageNo++ {
			page := historyGet[protocol.SegmentPage](s, e, members10, query)
			require.NotEmpty(t, page.Records)
			for i := range page.Records {
				j := i
				if back {
					j = len(page.Records) - 1 - i
				}
				require.Equal(t, fmt.Sprint(want), string(page.Records[j].RecordID))
				if back {
					want--
				} else {
					want++
				}
				if want == 200 {
					if back {
						want--
					} else {
						want++
					}
				}
			}
			if back {
				if !page.Page.HasBefore {
					break
				}
				query = "&before=" + string(*page.Page.First)
			} else {
				if !page.Page.HasAfter {
					break
				}
				query = "&after=" + string(*page.Page.Last)
			}
		}
		if back {
			require.Equal(t, 9, want)
		} else {
			require.Equal(t, 301, want)
		}
	}
}
