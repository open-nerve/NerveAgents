//go:build integration

package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// Track the batches actually sent on this connection, not just what was
// queued on disk. A lost acknowledgement still has to match its batch.
type ackRange struct {
	session     string
	first, last int
	tools       bool
	rejected    []protocol.RecordRejection
}

func (r *round) observeAck(batch *protocol.Records, ack *protocol.RecordsAck) {
	id, rows := batch.SessionID, batch.Records
	b := ackRange{session: id, first: rows[0].Seq, last: rows[len(rows)-1].Seq}
	for _, row := range rows {
		if row.Kind == "tool_call" || row.Kind == "tool_update" {
			b.tools = true
		}
	}
	if b.last != ack.AckedSeq {
		r.t.Errorf("confirmation %d does not end the batch %d..%d for this session", ack.AckedSeq, b.first, b.last)
	}
	b.rejected = ack.Rejected
	r.mu.Lock()
	replayed := b.tools && slices.ContainsFunc(r.confirmations, func(old ackRange) bool {
		return old.session == id && old.tools && old.last >= b.first && old.first <= b.last
	})
	r.confirmations = append(r.confirmations, b)
	r.mu.Unlock()
	if replayed {
		r.happened(replayedTools)
	}
}

func (r *round) checkHistory(j testutil.SimJournal) {
	r.mu.Lock()
	confirmed := slices.Clone(r.confirmations)
	r.mu.Unlock()
	for _, b := range confirmed {
		var expected []protocol.RecordRejection
		for i := b.first; i <= b.last; i++ {
			if r.skipped[written{b.session, i}] {
				expected = append(expected, protocol.RecordRejection{Seq: i, Reason: "invalid_record"})
			}
		}
		assert.Equal(r.t, expected, b.rejected, "refused records of %s at %d..%d", r.short(b.session), b.first, b.last)
	}
	for _, id := range r.living() {
		records := j.Records[id]
		positions := r.checkReceipts(id, records)
		want := expectedHistory(r.t, records, positions)
		r.checkMain(id, want)
	}
}

// Only record numbers are allocated by the database. No summary, link,
// status or count from the server is used to compute the expected view.
func (r *round) checkReceipts(id string, records []protocol.DurableRecord) map[int]protocol.PositiveLong {
	t := r.t
	rows, err := r.server.pool.Query(context.Background(), `SELECT h.seq,h.turn_id,h.kind,h.event_id,h.gap_before,
		h.tracking_enabled,coalesce(h.rejection,''),coalesce(r.id::text,'')
		FROM record_receipt h LEFT JOIN record r USING (session_id,seq)
		WHERE h.session_id=$1 ORDER BY h.seq`, id)
	require.NoError(t, err)
	defer rows.Close()
	positions := map[int]protocol.PositiveLong{}
	i := 0
	for rows.Next() {
		var seq int
		var turn, kind, event, rejected, position string
		var gap, tracking bool
		require.NoError(t, rows.Scan(&seq, &turn, &kind, &event, &gap, &tracking, &rejected, &position))
		require.Less(t, i, len(records))
		rec := records[i]
		i++
		require.Equal(t, i, seq)
		require.Equal(t, rec.Seq, seq)
		require.Equal(t, rec.TurnID, turn)
		require.Equal(t, rec.Kind, kind)
		require.Equal(t, rec.EventID, &event)
		require.False(t, gap)
		require.Equal(t, kind == "tool_tracking", tracking)
		skipped := r.skipped[written{id, seq}]
		if skipped {
			require.Equal(t, "invalid_record", rejected)
		} else {
			require.Empty(t, rejected)
		}
		visible := !skipped && kind != "tool_tracking" && kind != "tool_update" && kind != "approval_link"
		require.Equal(t, visible, position != "", "record number for %s at %d", kind, seq)
		positions[seq] = protocol.PositiveLong(position)
		key := written{id, seq}
		if before, ok := r.positions[key]; ok {
			require.Equal(t, before, positions[seq], "position changed for %s at %d", r.short(id), seq)
		}
		r.positions[key] = positions[seq]
	}
	require.NoError(t, rows.Err())
	require.Equal(t, len(records), i)
	return positions
}

type historyOrder struct {
	kind, turn string
	id         protocol.PositiveLong
}

type expectedSegment struct {
	members []*expectedMember
	closed  *protocol.PositiveLong
}

type expectedMember struct {
	historyOrder
	segment protocol.PositiveLong
	tool    *protocol.ToolOverview
	card    string
	state   protocol.ApprovalState
	link    *protocol.ToolLocation
}

type historyTable struct {
	main     []historyOrder
	segments map[protocol.PositiveLong]*expectedSegment
	coverage map[string]protocol.TurnOutcomeCoverage
}

// Replay the simulator's append-only journal. It emits two independent
// calls before a message, then links cards to one and reports outcomes
// after the boundary. A kill may leave a call without any result or an
// expiry without a card if the crash preceded its durable request.
func expectedHistory(t *testing.T, records []protocol.DurableRecord, positions map[int]protocol.PositiveLong) historyTable {
	h := historyTable{segments: map[protocol.PositiveLong]*expectedSegment{}, coverage: map[string]protocol.TurnOutcomeCoverage{}}
	active := map[string]protocol.PositiveLong{}
	calls := map[protocol.ToolIdentifier]*expectedMember{}
	cards := map[string]*expectedMember{}
	for _, rec := range records {
		turn, pos := rec.TurnID, positions[rec.Seq]
		var member *expectedMember
		if rec.Kind == "tool_call" || rec.Kind == "approval_requested" {
			if active[turn] == "" {
				active[turn] = pos
				h.segments[pos] = &expectedSegment{}
				h.main = append(h.main, historyOrder{"segment", turn, pos})
			}
			member = &expectedMember{historyOrder: historyOrder{rec.Kind, turn, pos}, segment: active[turn]}
			segment := h.segments[member.segment]
			segment.members = append(segment.members, member)
		}
		switch rec.Kind {
		case "tool_tracking":
			h.coverage[turn] = "complete"
		case "tool_call", "tool_update":
			var body protocol.ToolCallBody
			require.NoError(t, json.Unmarshal(rec.Body, &body))
			if member != nil {
				require.Nil(t, calls[body.CallKey])
				member.tool = &protocol.ToolOverview{CallKey: body.CallKey, Availability: "unsupported", Approvals: []protocol.ApprovalLocation{}}
				calls[body.CallKey] = member
			}
			call := calls[body.CallKey]
			require.NotNil(t, call)
			require.Equal(t, turn, call.turn)
			call.tool.Summary = body.Summary
		case "approval_requested":
			var body protocol.ApprovalRequestedBody
			require.NoError(t, json.Unmarshal(rec.Body, &body))
			member.kind, member.card, member.state.Status = "approval", body.ApprovalID, "pending"
			require.Nil(t, cards[member.card])
			cards[member.card] = member
		case "approval_link":
			var body protocol.ApprovalLinkBody
			require.NoError(t, json.Unmarshal(rec.Body, &body))
			call, card := calls[body.CallKey], cards[body.ApprovalID]
			require.NotNil(t, call)
			require.NotNil(t, card)
			require.Equal(t, turn, call.turn)
			require.Equal(t, turn, card.turn)
			card.link = &protocol.ToolLocation{CallKey: body.CallKey, RecordID: call.id, SegmentID: call.segment}
			call.tool.Approvals = append(call.tool.Approvals, protocol.ApprovalLocation{ApprovalID: card.card, RecordID: card.id, SegmentID: card.segment})
		case "approval_resolved":
			var body protocol.ApprovalResolvedBody
			require.NoError(t, json.Unmarshal(rec.Body, &body))
			if card := cards[body.ApprovalID]; card != nil {
				card.state = protocol.ApprovalState{Status: protocol.ApprovalStateStatus(body.Outcome), OptionID: body.OptionID}
			} else {
				require.Equal(t, "expired", string(body.Outcome))
				h.coverage[turn] = "incomplete"
			}
		case "agent_message", "turn_end", "notice":
			h.main = append(h.main, historyOrder{rec.Kind, turn, pos})
			if rec.Kind != "notice" && active[turn] != "" {
				h.segments[active[turn]].closed = &pos
				delete(active, turn)
			}
			if rec.Kind == "turn_end" {
				for _, m := range calls {
					s := &m.tool.Summary.Status
					if m.turn == turn && (*s == "pending" || *s == "running") {
						*s = "unknown"
					}
				}
			}
		default:
			t.Fatalf("unknown simulated event %s", rec.Kind)
		}
	}
	return h
}

func (s *expectedSegment) summary() protocol.SegmentSummary {
	var b protocol.SegmentSummary
	b.ClosedBy = s.closed
	for _, m := range s.members {
		b.LastRecordID = m.id
		if m.tool != nil {
			b.Calls++
			switch m.tool.Summary.Status {
			case "pending":
				b.Queued++
			case "running":
				b.Running++
			case "succeeded":
				b.Succeeded++
			case "failed":
				b.Failed++
			case "cancelled":
				b.Cancelled++
			case "unknown":
				b.Unknown++
			}
			continue
		}
		b.Approvals++
		switch m.state.Status {
		case "pending":
			b.Pending++
		case "expired":
			b.Expired++
		case "answered":
			if *m.state.OptionID == "yes" {
				b.Approved++
			} else {
				b.Refused++
			}
		}
	}
	return b
}

// Read through the public contract using the revision the watcher received.
// A replacement server has its own epoch even for an unchanged database.
func (r *round) checkMain(id string, want historyTable) {
	t := r.t
	s := r.watcher.shown[id]
	require.NotNil(t, s)
	path := "/sessions/" + id + "/records?view=2&epoch=" + string(s.epoch)
	var rows []protocol.HistoryRecord
	coverage := map[string]protocol.TurnOutcomeCoverage{}
	for query := ""; ; {
		var page protocol.HistoryPage
		require.True(t, r.watcher.get(path+query, &page))
		require.Equal(t, s.epoch, page.Epoch)
		require.Equal(t, s.revision, page.Revision)
		for _, turn := range page.Turns {
			if _, ok := want.coverage[turn.TurnID]; ok {
				coverage[turn.TurnID] = turn.Body.Coverage
			}
		}
		rows = append(page.Records, rows...)
		if !page.Page.HasBefore {
			break
		}
		require.NotNil(t, page.Page.First)
		next := "&before=" + string(*page.Page.First)
		require.NotEqual(t, query, next)
		query = next
	}
	assert.Equal(t, want.coverage, coverage)
	// The server also produces unnumbered notices, user messages and
	// ends of prompts which never ran. Compare these with the legacy
	// page. Everything the edge sent must retain the journal's order.
	var got, ordinary []historyOrder
	for _, row := range rows {
		if row.Kind != "segment" {
			ordinary = append(ordinary, historyOrder{row.Kind, row.TurnID, row.RecordID})
		}
		entry := historyOrder{row.Kind, row.TurnID, row.RecordID}
		if row.Kind == "user_message" || row.Kind == "turn_end" && want.coverage[row.TurnID] == "" ||
			row.Kind == "notice" && !slices.Contains(want.main, entry) {
			continue
		}
		got = append(got, entry)
		if row.Kind == "segment" {
			part := want.segments[row.RecordID]
			require.NotNil(t, part)
			var summary protocol.SegmentSummary
			require.NoError(t, json.Unmarshal(row.Body, &summary))
			assert.Equal(t, part.summary(), summary)
			r.checkMembers(s, row, part)
		}
	}
	assert.Equal(t, want.main, got, "main history of %s", r.short(id))
	var old []historyOrder
	for _, row := range r.users[0].shown[id].records {
		if row.Kind != "approval" {
			old = append(old, historyOrder{row.Kind, row.TurnID, protocol.PositiveLong(strconv.FormatInt(row.ID, 10))})
		}
	}
	assert.Equal(t, old, ordinary, "non-tool history of %s", r.short(id))
}

func (r *round) checkMembers(s *shown, head protocol.HistoryRecord, want *expectedSegment) {
	t := r.t
	path := fmt.Sprintf("/sessions/%s/segments/%s/records?view=2&epoch=%s", s.id, head.RecordID, s.epoch)
	var page protocol.SegmentPage
	require.True(t, r.watcher.get(path, &page))
	require.Equal(t, s.epoch, page.Epoch)
	require.Equal(t, s.revision, page.Revision)
	assert.Equal(t, head.Revision, page.Segment.Revision)
	assert.Equal(t, head.RecordID, page.Segment.RecordID)
	assert.Equal(t, want.summary(), page.Segment.Body)
	// The simulator never generates a segment large enough for two pages.
	require.False(t, page.Page.HasAfter || page.Page.HasBefore)
	require.Len(t, page.Records, len(want.members))
	for i, row := range page.Records {
		m := want.members[i]
		assert.Equal(t, m.historyOrder, historyOrder{row.Kind, row.TurnID, row.RecordID})
		assert.Equal(t, &m.segment, row.SegmentID)
		assert.Equal(t, m.link, row.Call)
		if m.tool != nil {
			var overview protocol.ToolOverview
			require.NoError(t, json.Unmarshal(row.Body, &overview))
			assert.Equal(t, *m.tool, overview)
			continue
		}
		var card protocol.ApprovalBody
		require.NoError(t, json.Unmarshal(row.Body, &card))
		assert.Equal(t, m.card, card.ApprovalID)
		assert.Equal(t, m.state, card.State)
		if row.Call != nil && row.Call.SegmentID != head.RecordID {
			r.tally.add(crossSegment)
		}
	}
}
