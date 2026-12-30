package sessions

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

// The maps contain only the bodies for this read. The SQL projections leave
// out all native binding fields and the body of every hidden update.
type historyViews struct {
	keys     []historyKey
	records  map[int64]protocol.TimelineChange
	pending  map[int64]protocol.ApprovalRow
	nested   map[int64]int
	segments []protocol.SegmentRow
	turns    map[string]protocol.TurnCoverage
}

func (h *historyRead) load(ctx context.Context, q *dbgen.Queries, keys []historyKey) error {
	h.keys = keys
	h.records = make(map[int64]protocol.TimelineChange)
	h.turns = make(map[string]protocol.TurnCoverage)
	h.pending = make(map[int64]protocol.ApprovalRow)
	h.nested = make(map[int64]int)
	var ordinary, calls []int64
	var turnIDs []string
	segments := dbgen.HistorySegmentsParams{SessionID: h.id}
	if h.list == historyMembers {
		segments.IDs = []int64{h.segment}
	}
	for _, k := range keys {
		switch k.Kind {
		case "turn":
		case "segment":
			segments.IDs = append(segments.IDs, k.ID)
		case "tool_call":
			calls = append(calls, k.ID)
		default:
			ordinary = append(ordinary, k.ID)
		}
		if h.list == historyMain || k.Kind == "turn" {
			turnIDs = append(turnIDs, k.TurnID)
		}
		if h.list == historyMain && k.Kind == "notice" {
			segments.Overlap = append(segments.Overlap, k.TurnID)
			if segments.LowerID == 0 || k.ID < segments.LowerID {
				segments.LowerID = k.ID
			}
			segments.UpperID = max(segments.UpperID, k.ID)
		}
	}
	if len(ordinary) > 0 {
		rows, err := q.HistoryRecords(ctx, dbgen.HistoryRecordsParams{SessionID: h.id, IDs: ordinary})
		if err != nil {
			return err
		}
		for _, row := range rows {
			record, err := historyRecord(row)
			if err != nil {
				return err
			}
			if row.Kind == kindApprovalRequested {
				card, err := approvalRow(record)
				if err != nil {
					return err
				}
				d := card.Body.Detail
				h.nested[row.ID] = len(card.Body.Options) + len(d.Diffs) + len(d.Paths) + len(d.Notes)
				if h.list == historyPending {
					h.pending[row.ID] = card
				}
			}
			h.records[row.ID] = record
		}
	}
	if len(calls) > 0 {
		if err := h.loadTools(ctx, q, calls); err != nil {
			return err
		}
	}
	if len(turnIDs) > 0 {
		rows, err := q.HistoryTurns(ctx, dbgen.HistoryTurnsParams{SessionID: h.id, TurnIds: turnIDs})
		if err != nil {
			return err
		}
		for _, row := range rows {
			h.turns[row.ID] = turnCoverage(row)
		}
	}
	if len(segments.IDs) > 0 || len(segments.Overlap) > 0 {
		rows, err := q.HistorySegments(ctx, segments)
		if err != nil {
			return err
		}
		if h.list == historyMembers && len(rows) != 1 {
			return invalidHistory()
		}
		for _, row := range rows {
			h.segments = append(h.segments, segmentRow(row))
		}
	}
	return nil
}

func historyRecord(row dbgen.HistoryRecordsRow) (protocol.TimelineChange, error) {
	old, err := timelineRecord(dbgen.ListTimelineRecordsRow{
		ID: row.ID, TurnID: row.TurnID, NativeID: row.NativeID, At: row.At, Kind: row.Kind, Body: row.Body,
		ApprovalStatus: row.ApprovalStatus, ApprovalOptionID: row.ApprovalOptionID,
	})
	if err != nil {
		return protocol.TimelineChange{}, err
	}
	v := protocol.TimelineChange{Kind: old.Kind, RecordID: recordNumber(row.ID), Revision: revisionOf(row.Revision), TurnID: old.TurnID, At: protocol.Timestamp(old.At), MessageID: old.MessageID, Body: old.Body}
	if row.Kind == kindApprovalRequested {
		if row.SegmentID != nil {
			v.SegmentID = new(recordNumber(*row.SegmentID))
		}
		v.AnswerCommandID = (*protocol.ToolIdentifier)(row.AnswerCommandID)
		if row.CallKey != nil && row.CallRecordID != nil && row.CallSegmentID != nil {
			v.Call = &protocol.ToolLocation{
				CallKey: protocol.ToolIdentifier(*row.CallKey), RecordID: recordNumber(*row.CallRecordID), SegmentID: recordNumber(*row.CallSegmentID),
			}
		}
	}
	return v, nil
}

// Direct links are a convenience, not the source of the approvals. A
// single call can own arbitrarily many cards, possibly in other segments.
// Always include the first link. Keep every card and its reverse link.
const approvalLinkBytes = 1 << 20

type approvalLinks struct {
	total int64
	bytes int
	rows  []protocol.ApprovalLocation
}

func (l *approvalLinks) add(card dbgen.HistoryLocationsRow) error {
	if card.SegmentID == nil {
		return fmt.Errorf("linked approval without segment")
	}
	if l.bytes >= approvalLinkBytes {
		return nil
	}
	loc := protocol.ApprovalLocation{
		ApprovalID: card.ApprovalID, RecordID: recordNumber(card.RecordID), SegmentID: recordNumber(*card.SegmentID),
	}
	data, err := protocol.Marshal(loc)
	if err != nil {
		return err
	}
	if len(l.rows) == 0 {
		l.total = card.Total
		l.bytes = 2 // array brackets
	} else {
		l.bytes++
	}
	l.bytes += len(data)
	if len(l.rows) == 0 || l.bytes <= approvalLinkBytes {
		l.rows = append(l.rows, loc)
	}
	return nil
}

func (h *historyRead) loadTools(ctx context.Context, q *dbgen.Queries, ids []int64) error {
	rows, err := q.HistoryTools(ctx, dbgen.HistoryToolsParams{SessionID: h.id, IDs: ids})
	if err != nil {
		return err
	}
	cards, err := q.HistoryLocations(ctx, dbgen.HistoryLocationsParams{
		SessionID: h.id, IDs: ids, MaxLinks: protocol.MaxListItems - 1, MaxBytes: approvalLinkBytes,
	})
	if err != nil {
		return err
	}
	locations := map[int64]*approvalLinks{}
	for _, card := range cards {
		if locations[card.ToolID] == nil {
			locations[card.ToolID] = &approvalLinks{}
		}
		if err := locations[card.ToolID].add(card); err != nil {
			return err
		}
	}
	for _, row := range rows {
		index := locations[row.RecordID]
		var links []protocol.ApprovalLocation
		if index != nil {
			links = index.rows
		}
		view := toolOverview(row, links)
		h.nested[row.RecordID] = len(links)
		if index != nil && index.total > int64(len(links)) {
			view.ApprovalCount = new(int(index.total))
		}
		body, err := protocol.Marshal(view)
		if err != nil {
			return err
		}
		h.records[row.RecordID] = protocol.TimelineChange{
			Kind: "tool_call", TurnID: row.TurnID, RecordID: recordNumber(row.RecordID), Revision: revisionOf(row.Revision),
			SegmentID: new(recordNumber(row.SegmentID)), At: protocol.Timestamp(protocol.FormatTime(row.At)), Body: body,
		}
	}
	return nil
}

func toolOverview(row dbgen.HistoryToolsRow, locations []protocol.ApprovalLocation) protocol.ToolOverview {
	summary := protocol.ToolSummary{
		Action: protocol.ToolAction(row.Action), Status: protocol.ToolStatus(row.Status), Path: (*protocol.ToolPath)(row.Path),
		Runtime: protocol.ToolCapability(row.Runtime), History: protocol.ToolCapability(row.History),
	}
	// Older rows have an empty object. Never forward the record body itself.
	if len(row.Body) > 2 {
		var header toolHeader
		if json.Unmarshal(row.Body, &header) == nil && header.Action == summary.Action && header.valid() {
			summary.Hint = &header.Hint
		}
	}
	if row.FileCount != nil {
		summary.FileCount = new(int(*row.FileCount))
	}
	if locations == nil {
		locations = []protocol.ApprovalLocation{}
	}
	var reader *protocol.ReaderKind
	if row.ItemType != nil && row.Format != nil && *row.Format == 1 {
		reader = push.Reader(protocol.ToolItemType(*row.ItemType))
	}
	return protocol.ToolOverview{
		Reader:  reader,
		CallKey: protocol.ToolIdentifier(row.CallKey), Summary: summary, Approvals: locations,
		Availability: detailAvailability(row.RefState, summary),
	}
}

// This is the row's capability. The current connection's capabilities
// can further restrict it without rewriting old rows. A runtime snapshot
// can match the execution before its native history turn is known.
func detailAvailability(refState *string, summary protocol.ToolSummary) protocol.ToolOverviewAvailability {
	if refState != nil && *refState == "conflict" {
		return "ambiguous"
	}
	active := summary.Status == "pending" || summary.Status == "running"
	capability := summary.History
	if active {
		capability = summary.Runtime
	}
	if capability == "unsupported" {
		return "unsupported"
	}
	if refState == nil || (*refState != "confirmed" && *refState != "pending") {
		return "unavailable"
	}
	if capability == "unknown" || (!active && *refState == "pending") {
		return "pending"
	}
	return "available"
}

func turnCoverage(row dbgen.HistoryTurnsRow) protocol.TurnCoverage {
	body := protocol.TurnOutcome{}
	switch {
	case row.ToolIncomplete:
		body.Coverage = "incomplete"
	case row.ToolMode == "legacy":
		body.Coverage = "legacy"
	case row.ToolMode == "enabled":
		body.Coverage = "complete"
	case row.Waiting || row.Status == "running" || row.Status == "awaiting_approval":
		body.Coverage = "pending"
	default:
		body.Coverage = "unstarted"
	}
	if row.FinalID > 0 {
		body.FinalRecordID = new(recordNumber(row.FinalID))
	}
	if row.RejectedID != "" {
		body.RejectedApprovalID = &row.RejectedID
	}
	return protocol.TurnCoverage{Kind: "turn", TurnID: row.ID, Revision: revisionOf(row.Revision), Body: body}
}

func segmentRow(row dbgen.HistorySegmentsRow) protocol.SegmentRow {
	s := row.ToolSegment
	body := protocol.SegmentSummary{
		LastRecordID: recordNumber(row.LastID), Calls: int(s.Calls), Queued: int(s.Pending), Running: int(s.Running),
		Failed: int(s.Failed), Cancelled: int(s.Cancelled), Unknown: int(s.Unknown),
		Approvals: int(s.Approvals), Pending: int(s.Awaiting), Approved: int(s.Approved), Refused: int(s.Rejected), Expired: int(s.Expired),
	}
	body.Succeeded = body.Calls - body.Queued - body.Running - body.Failed - body.Cancelled - body.Unknown
	body.Answered = body.Approvals - body.Pending - body.Approved - body.Refused - body.Expired
	if s.ClosedAtRecordID != nil {
		body.ClosedBy = new(recordNumber(*s.ClosedAtRecordID))
	}
	return protocol.SegmentRow{
		Kind: "segment", TurnID: s.TurnID, RecordID: recordNumber(s.SegmentID), Revision: revisionOf(s.Revision),
		At: protocol.Timestamp(protocol.FormatTime(row.At)), Body: body,
	}
}

func (h *historyRead) row(k historyKey) (protocol.TimelineChange, error) {
	v := protocol.TimelineChange{Kind: k.Kind, TurnID: k.TurnID, Revision: revisionOf(k.Revision)}
	switch k.Kind {
	case "turn":
		if turn, ok := h.turns[k.TurnID]; ok {
			var err error
			v.Body, err = protocol.Marshal(turn.Body)
			return v, err
		}
	case "segment":
		v.RecordID = recordNumber(k.ID)
		for _, s := range h.segments {
			if s.RecordID == v.RecordID {
				v.At = s.At
				var err error
				v.Body, err = protocol.Marshal(s.Body)
				return v, err
			}
		}
	default:
		if r, ok := h.records[k.ID]; ok && r.Kind == k.Kind && r.TurnID == k.TurnID {
			return r, nil
		}
	}
	return v, fmt.Errorf("missing visible timeline row")
}

func approvalRow(r protocol.TimelineChange) (protocol.ApprovalRow, error) {
	card := protocol.ApprovalRow{
		Kind: "approval", TurnID: r.TurnID, RecordID: r.RecordID, Revision: r.Revision, At: r.At,
		SegmentID: r.SegmentID, Call: r.Call, AnswerCommandID: r.AnswerCommandID,
	}
	if err := json.Unmarshal(r.Body, &card.Body); err != nil {
		return card, fmt.Errorf("read approval card: %T", err)
	}
	return card, nil
}
