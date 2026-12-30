package sessions

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strconv"
	"sync"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

// Timeline changes within one locked session. Sequence receipts, private
// scopes and unmodified repeats are not visible changes.
type timelineChanges struct {
	epoch    protocol.ToolIdentifier
	revision int64
	changed  dbgen.StampTimelineParams
	counts   map[int64]*dbgen.AddToSegmentParams
}

func (c *change) publishRevision(ctx context.Context) error {
	rows := c.changed
	rows.Records = c.records
	for id, t := range c.turns {
		if t.changed || t.coverage {
			rows.Turns = append(rows.Turns, id)
		}
	}
	if len(rows.Calls)+len(rows.Cards)+len(rows.Closed)+len(rows.Turns)+len(rows.Records) == 0 {
		return nil
	}
	for _, delta := range c.counts {
		n, err := c.tx.AddToSegment(ctx, *delta)
		if err != nil {
			return fmt.Errorf("update segment counts: %w", err)
		}
		if n != 1 {
			return ErrRecordConflict
		}
	}
	next, err := c.tx.NextRevision(ctx, c.sessionID)
	if err != nil {
		return fmt.Errorf("allocate a timeline revision: %w", err)
	}
	rows.SessionID, rows.Revision = c.sessionID, next
	if err := c.tx.StampTimeline(ctx, rows); err != nil {
		return fmt.Errorf("stamp the changed rows: %w", err)
	}
	c.revision = next
	c.tx.Publish(push.Event{SessionID: c.sessionID, Message: protocol.TimelineChangedPush{
		Type: "timeline_changed", SessionID: c.sessionID, Revision: protocol.Revision(strconv.FormatInt(next, 10)), Epoch: c.epoch, View: 2,
	}})
	return nil
}

func (c *change) segmentCounts(id int64) *dbgen.AddToSegmentParams {
	if c.counts == nil {
		c.counts = make(map[int64]*dbgen.AddToSegmentParams)
	}
	if c.counts[id] == nil {
		c.counts[id] = &dbgen.AddToSegmentParams{SessionID: c.sessionID, SegmentID: id}
	}
	return c.counts[id]
}

func (c *change) countCall(segment int64, status string, n int32) {
	if status == "" {
		return
	}
	delta := c.segmentCounts(segment)
	delta.Calls += n
	switch status {
	case "pending":
		delta.Pending += n
	case "running":
		delta.Running += n
	case "failed":
		delta.Failed += n
	case "cancelled":
		delta.Cancelled += n
	case "unknown":
		delta.Unknown += n
	}
}

// The first member fixes a segment's position. Never create one in response
// to a message, notification or receipt.
func (c *change) segment(ctx context.Context, t *turn, first int64) (int64, error) {
	if t.segment != 0 {
		return t.segment, nil
	}
	id, err := c.tx.ActiveSegment(ctx, t.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		id = first
		err = c.tx.StartSegment(ctx, dbgen.StartSegmentParams{SessionID: c.sessionID, TurnID: t.ID, SegmentID: id})
	}
	if err != nil {
		return 0, fmt.Errorf("open a segment: %w", err)
	}
	t.segment = id
	return id, nil
}

func (c *change) closeSegment(ctx context.Context, t *turn, id int64) error {
	if t.ToolMode != "enabled" {
		return nil
	}
	ids, err := c.tx.CloseSegment(ctx, dbgen.CloseSegmentParams{TurnID: t.ID, RecordID: id})
	if err != nil {
		return fmt.Errorf("close a segment: %w", err)
	}
	t.segment = 0
	c.changed.Closed = append(c.changed.Closed, ids...)
	return nil
}

func (c *change) endCalls(ctx context.Context, t *turn) error {
	if t.ToolMode != "enabled" {
		return nil
	}
	rows, err := c.tx.EndOpenCalls(ctx, dbgen.EndOpenCallsParams{SessionID: c.sessionID, TurnID: t.ID})
	if err != nil {
		return fmt.Errorf("finish unreported calls: %w", err)
	}
	for _, row := range rows {
		c.countCall(row.SegmentID, row.Previous, -1)
		c.countCall(row.SegmentID, "unknown", 1)
		c.changed.Calls = append(c.changed.Calls, row.RecordID)
		c.invalidateDetails([]int64{row.RecordID}, "finished")
	}
	return nil
}

func (c *change) setToolMode(ctx context.Context, t *turn, mode string) error {
	if err := c.tx.SetToolMode(ctx, dbgen.SetToolModeParams{ID: t.ID, SessionID: c.sessionID, ToolMode: mode}); err != nil {
		return fmt.Errorf("store tool tracking mode: %w", err)
	}
	t.ToolMode, t.coverage = mode, true
	return nil
}

// Only durable evidence from the original tracked turn can replace an
// enabled marker lost in a proven gap. A turn_end alone does not prove
// that the driver received the prompt.
func (c *change) restoreTracking(ctx context.Context, t *turn, r protocol.DurableRecord, restored bool) error {
	if t == nil || t.ToolMode != "pending" || t.hasEnd || r.EventID == nil {
		return nil
	}
	switch r.Kind {
	case "agent_message", kindApprovalRequested, "tool_scope", "tool_call", "tool_update", "approval_link":
	default:
		return nil
	}
	if !restored {
		gap, err := c.gapAfterTracking(ctx, t)
		if err != nil {
			return err
		}
		if !gap {
			return ErrRecordConflict
		}
	}
	if err := c.setToolMode(ctx, t, "enabled"); err != nil {
		return err
	}
	return c.markGap(ctx, t.ID)
}

func (c *change) gapAfterTracking(ctx context.Context, t *turn) (bool, error) {
	gap, err := c.tx.GapAfterTracking(ctx, dbgen.GapAfterTrackingParams{SessionID: c.sessionID, TurnID: t.ID})
	if err != nil {
		return false, fmt.Errorf("check for missing tool records: %w", err)
	}
	return gap, nil
}

// A missing dependency is only a permanent refusal if its loss is
// established. Otherwise the entire batch must remain unacknowledged.
func (c *change) missingParent(ctx context.Context, t *turn, restored bool, kind, key string) error {
	if !restored {
		digest := sha256.Sum256([]byte(key))
		refused, err := c.tx.RejectedParent(ctx, dbgen.RejectedParentParams{
			SessionID: c.sessionID, TurnID: t.ID, Kind: kind, RejectedParent: digest[:],
		})
		if err != nil {
			return fmt.Errorf("look for a refused parent: %w", err)
		}
		if refused {
			return skipped("the original call or approval was refused")
		}
		gap, err := c.gapAfterTracking(ctx, t)
		if err != nil {
			return err
		}
		if !gap {
			return ErrRecordConflict
		}
	}
	return skipped("the original call or approval was lost")
}

func (c *change) applyTracking(ctx context.Context, t *turn, r protocol.DurableRecord, restored bool) error {
	var body protocol.ToolTrackingBody
	if r.EventID == nil || json.Unmarshal(r.Body, &body) != nil {
		return ErrRecordConflict
	}
	if body.Mode == "incomplete" {
		if t != nil && t.ToolMode != "legacy" {
			return c.markIncomplete(ctx, t.ID, false)
		}
		// A late revocation can be followed by this marker, even in another
		// batch. Preserve an already marked ending or interrupted placeholder.
		// Never start a running turn or change an ordinary legacy turn.
		if t != nil && (!t.ToolIncomplete || t.EndedAt == nil) {
			return ErrRecordConflict
		}
		if !restored {
			gap, err := c.tx.HasRestoredPrefix(ctx, c.sessionID)
			if err != nil {
				return fmt.Errorf("check for a restored prefix: %w", err)
			}
			if !gap {
				return ErrRecordConflict
			}
		}
		return c.markGap(ctx, r.TurnID)
	}
	if body.Mode != "enabled" || t != nil && t.ToolMode == "legacy" {
		return ErrRecordConflict
	}
	if t == nil {
		var err error
		if t, err = c.addTurn(ctx, r.TurnID); err != nil {
			return err
		}
	}
	if t.ToolMode == "enabled" {
		return nil
	}
	return c.setToolMode(ctx, t, "enabled")
}

func (c *change) applyToolRecord(ctx context.Context, t *turn, r protocol.DurableRecord, restored bool) error {
	if r.EventID == nil {
		return ErrRecordConflict
	}
	if t.ToolMode == "legacy" {
		if restored && (r.Kind == "tool_update" || r.Kind == "approval_link") {
			return skipped("the original owner was lost")
		}

		return ErrRecordConflict
	}
	if t.ToolMode != "enabled" {
		if restored && r.Kind != "tool_scope" {
			return skipped("missing tool tracking record")
		}
		return ErrRecordConflict
	}
	switch r.Kind {
	case "tool_scope":
		var body protocol.ToolScopeBody
		if json.Unmarshal(r.Body, &body) != nil {
			return ErrRecordConflict
		}
		return c.confirmScope(ctx, t, body)
	case "approval_link":
		var body protocol.ApprovalLinkBody
		if json.Unmarshal(r.Body, &body) != nil {
			return skipped("invalid approval link")
		}
		return c.linkApproval(ctx, t, body, restored)
	default:
		var body protocol.ToolCallBody
		if json.Unmarshal(r.Body, &body) != nil {
			return skipped("invalid tool summary")
		}
		return c.storeCall(ctx, t, r, body, restored)
	}
}

// The first report owns the hint. Keep its action beside it so a later
// reclassification cannot reuse it. Do not store the wire body or reference.
type toolHeader struct {
	Action protocol.ToolAction `json:"action"`
	Hint   protocol.ToolHint   `json:"hint"`
}

// Only successful pairs of protocol enums enter the cache. A full page of
// similar calls need not validate the same classification hundreds of times.
var knownToolHeaders sync.Map

func (h toolHeader) valid() bool {
	if _, ok := knownToolHeaders.Load(h); ok {
		return true
	}
	raw, err := protocol.Marshal(protocol.ToolSummary{
		Action: h.Action, Hint: &h.Hint, Status: "unknown", Runtime: "unknown", History: "unknown",
	})
	if err != nil || protocol.Validate("ToolSummary", raw) != nil {
		return false
	}
	knownToolHeaders.Store(h, true)
	return true
}

func toolRecordBody(summary protocol.ToolSummary) (json.RawMessage, error) {
	if summary.Hint == nil {
		return json.RawMessage("{}"), nil
	}
	h := toolHeader{Action: summary.Action, Hint: *summary.Hint}
	if !h.valid() {
		return nil, skipped("invalid tool hint")
	}
	return protocol.Marshal(h)
}

func (c *change) storeCall(ctx context.Context, t *turn, r protocol.DurableRecord, body protocol.ToolCallBody, restored bool) error {
	key := string(body.CallKey)
	old, err := c.tx.GetToolCall(ctx, dbgen.GetToolCallParams{SessionID: c.sessionID, CallKey: key})
	newRow := errors.Is(err, pgx.ErrNoRows)
	if err != nil && !newRow {
		return fmt.Errorf("find a tool call: %w", err)
	}
	if !newRow && (old.TurnID != t.ID || old.LastSeq >= int64(r.Seq)) {
		return ErrRecordConflict
	}
	if differentTarget(old, body.Ref) {
		c.logConflict(t.ID)
		return c.revoke(ctx, []int64{old.RecordID})
	}
	if r.Kind == "tool_call" && !newRow {
		return nil
	}
	// The summary and its reference form one snapshot. A delayed
	// preliminary version must not replace a later confirmed path.
	if body.Ref != nil && old.BindingVersion != nil && int64(body.Ref.BindingVersion) < *old.BindingVersion {
		return nil
	}
	if r.Kind == "tool_update" && newRow {
		return c.missingParent(ctx, t, restored, "tool_call", key)
	}
	row := old
	if newRow {
		if t.hasEnd {
			return skipped("cannot place a new call after the end")
		}
		header, err := toolRecordBody(body.Summary)
		if err != nil {
			return err
		}
		seq := int64(r.Seq)
		id, err := c.addRecord(ctx, t, dbgen.CreateRecordParams{Kind: "tool_call", Body: header, Seq: &seq, At: c.reportedTime(r.At)})
		if err != nil {
			return err
		}
		segment, err := c.segment(ctx, t, id)
		if err != nil {
			return err
		}
		row = dbgen.ToolCall{RecordID: id, SessionID: c.sessionID, TurnID: t.ID, CallKey: key, SegmentID: segment}
	}
	summary := body.Summary
	current := string(summary.Status)
	stale := terminal(old.Status) && !terminal(current) ||
		old.Status == "unknown" && (current == "running" || current == "pending") ||
		old.Status == "running" && current == "pending"
	if terminal(old.Status) && terminal(current) && old.Status != current {
		// Keep the first definite result. A contradictory assertion cannot
		// replace the original target, even when it has a newer sequence.
		c.logConflict(t.ID)
		invalidate(&row)
	} else {
		if !stale {
			row.Status = current
			if t.hasEnd && (row.Status == "pending" || row.Status == "running") {
				row.Status = "unknown"
			}
			row.Action, row.Path = string(summary.Action), (*string)(summary.Path)
			row.FileCount = nil
			if summary.FileCount != nil {
				v := int64(*summary.FileCount)
				row.FileCount = &v
			}
			row.Runtime, row.History = string(summary.Runtime), string(summary.History)
		}
		if err := c.mergeReference(ctx, t, &row, body.Ref, restored); err != nil {
			return err
		}
	}
	if reflect.DeepEqual(row, old) {
		return nil
	}
	row.LastSeq = int64(r.Seq)
	n, err := c.tx.StoreToolCall(ctx, dbgen.StoreToolCallParams(row))
	if err != nil {
		return fmt.Errorf("store tool call: %w", err)
	}
	if n != 1 {
		return ErrRecordConflict
	}
	c.changed.Calls = append(c.changed.Calls, row.RecordID)
	if !newRow {
		ids := []int64{row.RecordID}
		switch {
		case row.RefState != nil && *row.RefState == "conflict":
			c.invalidateDetails(ids, "ambiguous")
		case (old.Status == "running" || old.Status == "pending") && row.Status != "running" && row.Status != "pending":
			c.invalidateDetails(ids, "finished")
		case !reflect.DeepEqual(row.BindingVersion, old.BindingVersion) || row.Runtime != old.Runtime || row.History != old.History:
			c.invalidateDetails(ids, "stale")
		}
	}
	c.countCall(row.SegmentID, old.Status, -1)
	c.countCall(row.SegmentID, row.Status, 1)
	if newRow {
		return c.linkReserved(ctx, t, key)
	}
	return nil
}

func terminal(status string) bool {
	return status == "succeeded" || status == "failed" || status == "cancelled"
}
