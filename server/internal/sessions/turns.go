package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// This file is all that changes turns and approvals. A turn in progress is
// awaiting_approval as long as one of its approvals is pending, and running
// otherwise. A turn that has ended has no pending approval.

// turn is a turn that a change has looked at, as it is in the transaction.
type turn struct {
	dbgen.Turn
	// Whether it has its turn_end. Without one it can have ended all the same, see
	// addTurn.
	hasEnd  bool
	changed bool
}

// skipped is why a record is not stored, although the database works: it does not
// go together with what is there.
type skipped string

func (s skipped) Error() string { return string(s) }

// turn returns the turn with this id, whatever session it belongs to, or nil if
// there is none. The id has to be a valid one.
func (c *change) turn(ctx context.Context, id string) (*turn, error) {
	if found := c.turns[id]; found != nil {
		return found, nil
	}
	row, err := c.tx.GetTurn(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read a turn: %w", err)
	}
	c.turns[id] = &turn{Turn: row.Turn, hasEnd: row.HasEnd}
	return c.turns[id], nil
}

// addTurn adds a turn that a machine reports and the server does not know, as it
// has been restored from a backup. A session has one turn in progress at most. If
// there is one, the new turn counts as interrupted, until its turn_end says how it
// has really ended.
func (c *change) addTurn(ctx context.Context, id string) (*turn, error) {
	active, err := c.activeTurn(ctx)
	if err != nil {
		return nil, err
	}
	status := protocol.TurnStatusRunning
	if active != nil {
		status = protocol.TurnStatusInterrupted
	}
	t, err := c.createTurn(ctx, id, status)
	if err != nil {
		return nil, err
	}
	c.logLater(slog.LevelWarn, "a turn that the server did not know has been added", "turn", id, "status", t.Status)
	return t, nil
}

// startTurn starts a turn with a message of the user. If there is one in progress
// already, the error is turn_in_progress.
func (c *change) startTurn(ctx context.Context, text string) (*turn, error) {
	active, err := c.activeTurn(ctx)
	if err != nil {
		return nil, err
	}
	if active != nil {
		return nil, apierr.New(protocol.ErrorCodeTurnInProgress, "a turn is in progress")
	}
	t, err := c.createTurn(ctx, ids.New(), protocol.TurnStatusRunning)
	if err != nil {
		return nil, err
	}
	message, err := c.written(kindUserMessage, protocol.UserMessageBody{Text: text})
	if err != nil {
		return nil, err
	}
	if _, err := c.addRecord(ctx, t, message); err != nil {
		return nil, err
	}
	return t, c.touch(ctx)
}

// createTurn stores a turn that is running, or interrupted from the start.
func (c *change) createTurn(ctx context.Context, id string, status protocol.TurnStatus) (*turn, error) {
	params := dbgen.CreateTurnParams{ID: id, SessionID: c.sessionID, Status: string(status), StartedAt: c.now}
	if status != protocol.TurnStatusRunning {
		params.EndedAt = &c.now
	}
	row, err := c.tx.CreateTurn(ctx, params)
	if err != nil {
		return nil, fmt.Errorf("add a turn: %w", err)
	}
	c.turns[id] = &turn{Turn: row, changed: true}
	c.session = c.session || row.EndedAt == nil // it has a turn in progress now
	return c.turns[id], nil
}

// addRecord stores a record of the turn. The fields that follow from the others
// are filled in here.
func (c *change) addRecord(ctx context.Context, t *turn, r dbgen.CreateRecordParams) (int64, error) {
	r.SessionID, r.TurnID = c.sessionID, t.ID
	r.BodySize = int32(min(len(r.Body), math.MaxInt32)) //nolint:gosec // cut to what fits
	id, err := c.tx.CreateRecord(ctx, r)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, skipped("the session has this message already")
	}
	if err != nil {
		return 0, fmt.Errorf("store a record: %w", err)
	}
	c.records = append(c.records, id)
	return id, nil
}

// written is a record of the server itself, which has no seq.
func (c *change) written(kind string, body any) (dbgen.CreateRecordParams, error) {
	encoded, err := protocol.Marshal(body)
	return dbgen.CreateRecordParams{Kind: kind, Body: encoded, At: c.now}, err
}

func (c *change) requestApproval(ctx context.Context, t *turn, r dbgen.CreateRecordParams, callKey *string) error {
	var body protocol.ApprovalRequestedBody
	if err := json.Unmarshal(r.Body, &body); err != nil {
		return skipped("its body cannot be read")
	}
	// The delivery id and call key belong to the envelope. Only the
	// independently validated approval is part of the timeline body.
	var err error
	r.Body, err = protocol.Marshal(body)
	if err != nil {
		return err
	}
	existing, err := c.approval(ctx, body.ApprovalID)
	if err == nil {
		return c.sameRequest(ctx, existing, t.ID, body, callKey)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	id, err := c.addRecord(ctx, t, r)
	if err != nil {
		return err
	}
	params := dbgen.CreateApprovalParams{
		RecordID: id, SessionID: c.sessionID, TurnID: t.ID, ApprovalID: body.ApprovalID,
		Status: string(protocol.ApprovalStateStatusPending), PendingCallKey: callKey,
	}
	if t.EndedAt != nil {
		params.Status, params.ResolvedAt = string(protocol.ApprovalStateStatusExpired), &c.now
	}
	if err := c.tx.CreateApproval(ctx, params); err != nil {
		return fmt.Errorf("store an approval: %w", err)
	}
	return c.setStatus(ctx, t, protocol.TurnStatusAwaitingApproval)
}

// occupyApproval has the command give the answer to an approval. If it is not
// pending, or another command is answering it, the error is approval_not_pending.
// The pages see no change until the machine says that the answer has been given; if
// the command fails, answerEnded releases the approval.
func (c *change) occupyApproval(ctx context.Context, approvalID, commandID string) error {
	occupied, err := c.tx.OccupyApproval(ctx, dbgen.OccupyApprovalParams{SessionID: c.sessionID, ApprovalID: approvalID, CommandID: commandID})
	if err != nil {
		return fmt.Errorf("occupy an approval: %w", err)
	}
	if occupied == 0 {
		return apierr.New(protocol.ErrorCodeApprovalNotPending, "the approval is not pending")
	}
	return nil
}

// resolveApproval keeps the record only to know it again when it comes twice.
func (c *change) resolveApproval(ctx context.Context, t *turn, r dbgen.CreateRecordParams) error {
	var body protocol.ApprovalResolvedBody
	if err := json.Unmarshal(r.Body, &body); err != nil {
		return skipped("its body cannot be read")
	}
	approval, err := c.approval(ctx, body.ApprovalID)
	if errors.Is(err, pgx.ErrNoRows) {
		return skipped("the session has no such approval")
	}
	if err != nil {
		return err
	}
	if approval.ApprovalID != body.ApprovalID {
		return ErrRecordConflict
	}
	if approval.Status != string(protocol.ApprovalStateStatusPending) {
		// An expiry can precede the late answer or follow a saved one.
		if approval.Status == "expired" || body.Outcome == "expired" || (approval.Status == "answered" && approval.OptionID != nil && body.OptionID != nil && *approval.OptionID == *body.OptionID) {
			return nil
		}
		return ErrRecordConflict
	}
	if t == nil {
		if t, err = c.turn(ctx, approval.TurnID); err != nil {
			return err
		}
		if t == nil {
			return ErrRecordConflict
		}
	}
	if _, err := c.addRecord(ctx, t, r); err != nil {
		return err
	}
	err = c.tx.ResolveApproval(ctx, dbgen.ResolveApprovalParams{
		RecordID: approval.RecordID, Status: string(body.Outcome), OptionID: body.OptionID, Now: c.now,
	})
	if err != nil {
		return fmt.Errorf("resolve an approval: %w", err)
	}
	c.approvals = append(c.approvals, approval.RecordID)

	left, err := c.tx.HasPendingApprovals(ctx, approval.TurnID)
	if err != nil {
		return fmt.Errorf("look for pending approvals: %w", err)
	}
	if left {
		return nil
	}
	waiting, err := c.turn(ctx, approval.TurnID) // the approval knows better than the record
	if err != nil {
		return err
	}
	return c.setStatus(ctx, waiting, protocol.TurnStatusRunning)
}

// approval returns pgx.ErrNoRows as it is.
func (c *change) approval(ctx context.Context, id string) (dbgen.Approval, error) {
	row, err := c.tx.GetApproval(ctx, dbgen.GetApprovalParams{SessionID: c.sessionID, ApprovalID: id})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return row, fmt.Errorf("read an approval: %w", err)
	}
	return row, err
}

// setStatus changes the status of a turn in progress, and does nothing to one that
// has ended.
func (c *change) setStatus(ctx context.Context, t *turn, status protocol.TurnStatus) error {
	if t.EndedAt != nil || t.Status == string(status) {
		return nil
	}
	row, err := c.tx.SetTurnStatus(ctx, dbgen.SetTurnStatusParams{ID: t.ID, Status: string(status)})
	if err != nil {
		return fmt.Errorf("change the status of a turn: %w", err)
	}
	t.Turn, t.changed, c.session = row, true, true
	return nil
}

// endTurn stores a turn_end and all that follows from it. There is no other way in
// which a turn ends, whether the machine reports it or the server concludes it. A
// turn has one turn_end; any other is skipped.
func (c *change) endTurn(ctx context.Context, t *turn, end dbgen.CreateRecordParams) error {
	if t.hasEnd {
		return skipped("the turn has its end already")
	}
	var reason string
	fields := map[string]json.RawMessage{}
	if json.Unmarshal(end.Body, &fields) != nil || json.Unmarshal(fields["reason"], &reason) != nil {
		return skipped("its body cannot be read")
	}
	// These are all the numbers in the bodies of records. The definition takes 1e100
	// for an integer. The database writes it out in full, which makes it too long
	// for the definition when the record is pushed.
	dropUnless[protocol.Usage](fields, "usage")
	dropUnless[int](fields, "durationMs")
	var usage *json.RawMessage
	if counts, ok := fields["usage"]; ok {
		usage = &counts
	}
	var err error
	if end.Body, err = protocol.Marshal(fields); err != nil {
		return err
	}
	if _, err := c.addRecord(ctx, t, end); err != nil {
		return err
	}
	expired, err := c.tx.ExpireApprovals(ctx, dbgen.ExpireApprovalsParams{TurnID: t.ID, Now: c.now})
	if err != nil {
		return fmt.Errorf("expire the approvals of a turn: %w", err)
	}
	c.approvals = append(c.approvals, expired...)
	row, err := c.tx.EndTurn(ctx, dbgen.EndTurnParams{ID: t.ID, Status: reason, Now: c.now, Usage: usage})
	if err != nil {
		return fmt.Errorf("end a turn: %w", err)
	}
	t.Turn, t.hasEnd, t.changed = row, true, true
	c.logLater(slog.LevelInfo, "a turn has ended", "turn", t.ID, "status", row.Status, "by_machine", end.Seq != nil)
	return c.touch(ctx)
}

// dropUnless removes a field whose value does not fit the type.
func dropUnless[T any](fields map[string]json.RawMessage, name string) {
	if json.Unmarshal(fields[name], new(T)) != nil {
		delete(fields, name)
	}
}

// touch sorts the session before the others, which a prompt and the end of a turn do.
func (c *change) touch(ctx context.Context) error {
	if err := c.tx.SetSessionUpdated(ctx, dbgen.SetSessionUpdatedParams{ID: c.sessionID, Now: c.now}); err != nil {
		return fmt.Errorf("change the time of the session: %w", err)
	}
	c.session = true
	return nil
}

// concludeTurn ends a turn of which the machine will not report the end.
func (c *change) concludeTurn(ctx context.Context, t *turn, reason protocol.TurnEndReason) error {
	end, err := c.written(kindTurnEnd, protocol.TurnEndBody{Reason: reason})
	if err != nil {
		return err
	}
	return c.endTurn(ctx, t, end)
}

// logLater logs what the change has done once it is committed.
func (c *change) logLater(level slog.Level, what string, about ...any) {
	about = append([]any{"session", c.sessionID}, about...)
	c.tx.AfterCommit(func() { slog.Log(context.Background(), level, what, about...) })
}
