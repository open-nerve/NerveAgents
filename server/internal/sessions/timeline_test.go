//go:build integration

package sessions_test

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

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
