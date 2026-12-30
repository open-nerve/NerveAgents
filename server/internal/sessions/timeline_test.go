//go:build integration

package sessions_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

const mib = 1 << 20

func (s *site) page(query string) protocol.RecordPage {
	s.t.Helper()
	page := testutil.Decode[protocol.RecordPage](s.t, s.Send("GET", s.path("/records"+query), ""))
	assert.True(s.t, slices.IsSortedFunc(page.Records, func(a, b protocol.TimelineRecord) int { return int(a.ID - b.ID) }), query)
	return page
}

func idsOf(page protocol.RecordPage) []int64 {
	list := []int64{}
	for _, record := range page.Records {
		list = append(list, record.ID)
	}
	return list
}

// fill stores n records whose bodies count as size bytes each. Every tenth is an
// approval_resolved. It returns the ids of the others.
func (s *site) fill(n, size int) []int64 {
	s.t.Helper()
	turn := s.startTurn()
	s.Execute(`INSERT INTO record (session_id, turn_id, seq, native_id, kind, body, body_size, at)
		SELECT $1, $2, i, CASE WHEN i % 10 <> 0 THEN 'n' || i END, CASE WHEN i % 10 = 0 THEN 'approval_resolved' ELSE 'agent_message' END,
			CASE WHEN i % 10 = 0 THEN '{"approvalId":"a","outcome":"expired"}'::jsonb ELSE '{"text":"a secret"}'::jsonb END, $4, now()
		FROM generate_series(1, $3::int) i`, s.session, turn, n, size)
	rows, err := s.pool.Query(s.t.Context(), `SELECT id FROM record WHERE session_id = $1 AND kind <> 'approval_resolved' ORDER BY id`, s.session)
	require.NoError(s.t, err)
	defer rows.Close()
	list := []int64{}
	for rows.Next() {
		var id int64
		require.NoError(s.t, rows.Scan(&id))
		list = append(list, id)
	}
	require.NoError(s.t, rows.Err())
	return list
}

// backwards and forwards read the whole timeline page by page, as the page does when
// the user scrolls up, and after it was offline. They return the ids of each page.

func (s *site) backwards() (pages [][]int64) {
	s.t.Helper()
	for page := s.page(""); ; page = s.page(fmt.Sprint("?before=", pages[0][0])) {
		require.NotEmpty(s.t, page.Records)
		pages = slices.Insert(pages, 0, idsOf(page))
		if !page.HasMore {
			assert.Empty(s.t, s.page(fmt.Sprint("?before=", pages[0][0])).Records)
			return pages
		}
	}
}

func (s *site) forwards() (pages [][]int64) {
	s.t.Helper()
	last := int64(1) // a record of another session, see the test
	for {
		page := s.page(fmt.Sprint("?after=", last))
		require.NotEmpty(s.t, page.Records)
		pages = append(pages, idsOf(page))
		last = page.Records[len(page.Records)-1].ID
		if !page.HasMore {
			assert.Empty(s.t, s.page(fmt.Sprint("?after=", last)).Records)
			return pages
		}
	}
}

func lengths(pages [][]int64) (list []int) {
	for _, page := range pages {
		list = append(list, len(page))
	}
	return list
}

func TestRecords_PagesTogetherHaveEveryRecordOnce(t *testing.T) {
	for name, tt := range map[string]struct {
		n, size             int
		backwards, forwards []int
	}{
		"few":                    {9, 100, []int{9}, []int{9}},
		"exactly one page":       {222, 100, []int{200}, []int{200}},
		"one more than a page":   {223, 100, []int{1, 200}, []int{200, 1}},
		"several pages":          {555, 100, []int{100, 200, 200}, []int{200, 200, 100}},
		"large ones":             {44, mib, []int{8, 8, 8, 8, 8}, []int{8, 8, 8, 8, 8}},
		"a little above an 8th":  {20, mib + 1, []int{4, 7, 7}, []int{7, 7, 4}},
		"larger than a page may": {3, 9 * mib, []int{1, 1, 1}, []int{1, 1, 1}},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			// Those of others are not shown, whether their sessions or their records come
			// before or after.
			var all [5]string
			for i := range all {
				all[i] = s.addSession(s.machine.id)
			}
			fill := func(session string, n, size int) []int64 { s.session = session; return s.fill(n, size) }
			fill(all[0], 2, 100)
			fill(all[4], 2, 100)
			mine := all[2]
			want := fill(mine, tt.n, tt.size)
			fill(all[1], 2, 100)
			fill(all[3], 2, 100)
			s.session = mine

			pages := s.backwards()
			assert.Equal(t, tt.backwards, lengths(pages))
			assert.Equal(t, want, slices.Concat(pages...))
			pages = s.forwards()
			assert.Equal(t, tt.forwards, lengths(pages))
			assert.Equal(t, want, slices.Concat(pages...))
		})
	}
}

// The bodies are really that large here, and the answers must not be larger than what
// the limit allows, apart from what each record has besides its body.
func TestRecords_FortyOfOneMiB_ComeInSeveralPages(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.Execute(`INSERT INTO record (session_id, turn_id, seq, native_id, kind, body, body_size, at)
		SELECT $1, $2, i, 'n' || i, 'agent_message', jsonb_build_object('text', repeat('x', $3)), $3 + 11, now()
		FROM generate_series(1, 40) i`, s.session, s.startTurn(), mib-11)
	list, before := []int64{}, ""
	for range 5 {
		res := s.Send("GET", s.path("/records"+before), "")
		assert.Less(t, res.Body.Len(), 8*mib+8*1000)
		page := testutil.Decode[protocol.RecordPage](t, res)
		require.Len(t, page.Records, 8)
		list = append(idsOf(page), list...)
		before = fmt.Sprint("?before=", list[0])
		assert.Equal(t, len(list) < 40, page.HasMore)
	}
	assert.True(t, slices.IsSorted(list))
	assert.Len(t, slices.Compact(list), 40)
}

func TestRecords_OfAllKinds(t *testing.T) {
	s := newSite(t, sessions.Options{})
	empty := s.page("")
	assert.Empty(t, empty.Records)
	assert.False(t, empty.HasMore)

	prompt, _ := s.said("a secret question")
	s.report(message(1, prompt.TurnID, "n1"), requested(2, prompt.TurnID, "a1"), requested(3, prompt.TurnID, "a2"),
		requested(4, prompt.TurnID, "a3"), answered(5, prompt.TurnID, "a1", "no"), expired(6, prompt.TurnID, "a2"), notice(7, prompt.TurnID))

	page := s.page("")
	kinds, states := []string{}, []string{}
	for _, record := range page.Records {
		assert.Equal(t, prompt.TurnID, record.TurnID)
		kinds = append(kinds, record.Kind)
		if record.Kind == "approval" {
			var body protocol.ApprovalBody
			require.NoError(t, json.Unmarshal(record.Body, &body))
			states = append(states, string(body.State.Status))
			if body.State.OptionID != nil {
				assert.Equal(t, "no", *body.State.OptionID)
			}
		}
	}
	assert.Equal(t, []string{"user_message", "agent_message", "approval", "approval", "approval", "notice"}, kinds)
	assert.Equal(t, []string{"answered", "expired", "pending"}, states)
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM record WHERE kind = 'approval_resolved' AND body->>'approvalId' = 'a1'`))

	// What is pushed is what is fetched.
	for i, record := range page.Records[:2] {
		pushed := []protocol.TimelineRecord{}
		for _, event := range s.recorder.Events() {
			if m, ok := event.Message.(protocol.RecordPush); ok && m.Record.ID == record.ID {
				pushed = append(pushed, m.Record)
			}
		}
		require.Len(t, pushed, 1, i)
		assert.JSONEq(t, encoded(pushed[0]), encoded(record))
	}
}

func TestRecords_InvalidPosition(t *testing.T) {
	s := newSite(t, sessions.Options{})
	for _, query := range []string{
		"before=1&after=1", "before=&after=1", "before=0", "after=0", "before=-1", "after=", "before", "after=x", "after=1.0", "before=0x1",
		"after=9223372036854775808", "after=1&after=2", "before=%zz", "after=1;before=2",
	} {
		testutil.RequireError(t, s.Send("GET", s.path("/records?"+query), ""), 400, protocol.ErrorCodeInvalidRequest)
	}
	assert.Empty(t, s.page("?after=9223372036854775807&other=1").Records)
}

func TestLegacyView_OnlyVisibleRecordsCountTowardsPagination(t *testing.T) {
	s := newSite(t, sessions.Options{})
	original := s.session
	s.session = s.addSession(s.machine.id)
	s.fill(1, 1)
	s.session = original
	turn := s.startTurn()
	// Deliberately put a not-yet-known kind into the hidden set, too.
	s.Execute(`INSERT INTO record (session_id,turn_id,kind,body,body_size,at)
 SELECT $1,$2,CASE WHEN i IN (1,403) THEN 'user_message'
 ELSE (ARRAY['tool_tracking','tool_call','tool_update','tool_scope','approval_link','future'])[1+i%6] END,
 CASE WHEN i IN (1,403) THEN '{"text":"visible"}'::jsonb ELSE '{}'::jsonb END,
 CASE WHEN i IN (1,403) THEN 18 ELSE 1000000 END,now()
 FROM generate_series(1,804) i ORDER BY i`, s.session, turn)
	want := []int64{int64(s.Number("SELECT min(id) FROM record WHERE session_id=$1", s.session)), int64(s.Number("SELECT max(id) FROM record WHERE session_id=$1 AND kind='user_message'", s.session))}
	hidden := int64(s.Number("SELECT min(id) FROM record WHERE session_id=$1 AND kind='tool_call'", s.session))
	rows, err := dbgen.New(s.pool).ListTimelineRecords(t.Context(), []int64{hidden})
	require.NoError(t, err)
	assert.Empty(t, rows)
	page := s.page("")
	require.Equal(t, want, idsOf(page))
	assert.False(t, page.HasMore)
	assert.Equal(t, [][]int64{want}, s.backwards())
	assert.Equal(t, [][]int64{want}, s.forwards())
}

func TestLegacyView_SameApprovalUntilItsResult(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	first, second := requested(1, turn, "a1"), requested(2, turn, "a2")
	key, event := "call_2", "event_2"
	second.CallKey, second.EventID = &key, &event
	s.report(first, second)
	require.Equal(t, &key, s.approval("a2").PendingCallKey)
	assert.Zero(t, s.Number(`SELECT count(*) FROM record WHERE body ?| array['eventId','callKey'] AND session_id=$1`, s.session))
	// Even if a newer writer stores extra information it cannot reach the old page.
	s.Execute(`UPDATE record SET body=body || '{"callKey":"private","ref":{}}'::jsonb WHERE session_id=$1 AND body->>'approvalId'='a2'`, s.session)
	check := func(status string) {
		t.Helper()
		page := s.page("")
		require.Len(t, page.Records, 2)
		r := page.Records[1]
		assert.Equal(t, "approval", r.Kind)
		assert.NotContains(t, string(r.Body), "callKey")
		assert.NotContains(t, string(r.Body), "ref")
		var body protocol.ApprovalBody
		require.NoError(t, json.Unmarshal(r.Body, &body))
		assert.Equal(t, "a2", body.ApprovalID)
		require.Len(t, body.Options, 2)
		assert.Equal(t, "no", body.Options[1].OptionID)
		assert.Equal(t, status, string(body.State.Status))
	}
	check("pending")
	command := testutil.Decode[protocol.CommandAccepted](t, s.reply("a2", "no"))
	s.done(command.CommandID, `{}`)
	check("pending")
	testutil.RequireError(t, s.reply("a2", "yes"), 409, protocol.ErrorCodeApprovalNotPending)
	assert.Equal(t, "pending", s.approval("a1").Status)
	s.report(answered(3, turn, "a2", "no"))
	check("answered")
}

func TestLegacyView_NoAmbiguousView(t *testing.T) {
	s := newSite(t, sessions.Options{})
	for _, query := range []string{"view=", "view=02", "view=2&view=1", "view=1&view=2", "view=other"} {
		testutil.RequireError(t, s.Send("GET", s.path("/records?"+query), ""), 400, protocol.ErrorCodeInvalidRequest)
	}
}

func TestLegacyView_MixedKindsAndBodyProjection(t *testing.T) {
	s := newSite(t, sessions.Options{})
	prompt, _ := s.said("hi")
	turn := prompt.TurnID
	hidden := func() {
		s.Execute(`INSERT INTO record(session_id,turn_id,kind,at,body,body_size)
      SELECT $1,$2,kind,now(),'{"private":1}'::jsonb,13
      FROM unnest(ARRAY['tool_call','tool_scope','tool_update','approval_link']) AS kind`, s.session, turn)
	}
	hidden()
	s.report(message(1, turn, "m1"), requested(2, turn, "a1"))
	hidden()
	s.report(notice(3, turn), answered(4, turn, "a1", "yes"), ended(5, turn, "completed"))
	hidden()
	s.Execute(`UPDATE record SET body=body || '{"private":true,"callKey":"internal"}'::jsonb,
    native_id=coalesce(native_id,'private-'||id) WHERE session_id=$1`, s.session)
	page := s.page("")
	kinds := []string{}
	for _, r := range page.Records {
		kinds = append(kinds, r.Kind)
		assert.NotContains(t, string(r.Body), "private")
		assert.NotContains(t, string(r.Body), "callKey")
		if r.Kind != "agent_message" {
			assert.Nil(t, r.MessageID)
		}
	}
	assert.Equal(t, []string{"user_message", "agent_message", "approval", "notice", "turn_end"}, kinds)
	assert.NoError(t, protocol.Validate("RecordPage", []byte(encoded(page))))
}

func TestLegacyView_MissingApprovalStateNeverReturnsRawBody(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.Execute(`INSERT INTO record(session_id,turn_id,kind,body,body_size,at)
 VALUES($1,$2,'approval_requested','{"callKey":"private"}',21,now())`, s.session, turn)
	response := s.Send("GET", s.path("/records"), "")
	testutil.RequireError(t, response, 500, protocol.ErrorCodeInternal)
	assert.NotContains(t, response.Body.String(), "private")
}

func TestLegacyView_NeverAnswersViewTwoWithAnOldPage(t *testing.T) {
	s := newSite(t, sessions.Options{})
	response := s.Send("GET", s.path("/records?view=2"), "")
	require.Equal(t, http.StatusOK, response.Code)
	assert.NoError(t, protocol.Validate("HistoryPage", response.Body.Bytes()))
	assert.Error(t, protocol.Validate("RecordPage", response.Body.Bytes()))
}
