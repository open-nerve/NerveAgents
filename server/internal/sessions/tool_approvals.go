package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func (c *change) linkReserved(ctx context.Context, t *turn, key string) error {
	ids, err := c.tx.LinkReservedCards(ctx, dbgen.LinkReservedCardsParams{SessionID: c.sessionID, TurnID: t.ID, CallKey: key})
	if err != nil {
		return fmt.Errorf("link reserved approvals: %w", err)
	}
	if len(ids) == 0 {
		return nil
	}
	// Each new link changes the list of approval locations on the call.
	// Its segment may already be closed, on a different history page.
	call, err := c.tx.GetToolCall(ctx, dbgen.GetToolCallParams{SessionID: c.sessionID, CallKey: key})
	if err != nil {
		return fmt.Errorf("read the newly linked call: %w", err)
	}
	c.changed.Calls = append(c.changed.Calls, call.RecordID)
	c.changed.Cards = append(c.changed.Cards, ids...)
	return nil
}

func (c *change) linkApproval(ctx context.Context, t *turn, body protocol.ApprovalLinkBody, restored bool) error {
	key := string(body.CallKey)
	card, err := c.approval(ctx, body.ApprovalID)
	if errors.Is(err, pgx.ErrNoRows) {
		return c.missingParent(ctx, t, restored, kindApprovalRequested, body.ApprovalID)
	}
	if err != nil {
		return err
	}
	if card.SegmentID == nil || card.TurnID != t.ID || card.ApprovalID != body.ApprovalID {
		return ErrRecordConflict
	}
	if card.CallKey != nil {
		if *card.CallKey == key {
			return nil
		}
		return ErrRecordConflict
	}
	call, err := c.tx.GetToolCall(ctx, dbgen.GetToolCallParams{SessionID: c.sessionID, CallKey: key})
	if errors.Is(err, pgx.ErrNoRows) {
		return c.missingParent(ctx, t, restored, "tool_call", key)
	}
	if err != nil {
		return fmt.Errorf("read the approved call: %w", err)
	}
	if call.TurnID != t.ID {
		return ErrRecordConflict
	}
	n, err := c.tx.LinkApproval(ctx, dbgen.LinkApprovalParams{RecordID: card.RecordID, CallKey: key})
	if err != nil {
		return fmt.Errorf("link an approval: %w", err)
	}
	if n != 1 {
		return ErrRecordConflict
	}
	c.changed.Calls = append(c.changed.Calls, call.RecordID)
	c.changed.Cards = append(c.changed.Cards, card.RecordID)
	return nil
}

// Tracked answers use the original command id as their event id. A late
// answer to a released claim is already settled. A backup can have lost
// the command entirely: the card still has to close in that case.
func (c *change) answerIsCurrent(ctx context.Context, a dbgen.Approval, id string, choice *string, restored bool) (bool, error) {
	command, err := c.tx.GetCommand(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		if a.AnswerCommandID != nil {
			return false, nil
		}
		if !restored {
			gap, err := c.tx.GapAfterApproval(ctx, dbgen.GapAfterApprovalParams{SessionID: c.sessionID, RecordID: a.RecordID})
			if err != nil {
				return false, fmt.Errorf("check for missing approval command: %w", err)
			}
			if !gap {
				return false, ErrRecordConflict
			}
		}
		return true, c.markGap(ctx, a.TurnID)
	}
	if err != nil {
		return false, fmt.Errorf("check answer command: %w", err)
	}
	if command.SessionID == nil || *command.SessionID != c.sessionID || command.Kind != "answer_approval" {
		return false, ErrRecordConflict
	}
	params, err := paramsOf[protocol.AnswerApprovalParams](command)
	if err != nil {
		return false, err
	}
	if params.ApprovalID != a.ApprovalID || params.SessionID != c.sessionID {
		return false, ErrRecordConflict
	}
	if a.AnswerCommandID == nil || *a.AnswerCommandID != id {
		return false, nil
	}
	if choice == nil || params.OptionID != *choice {
		return false, ErrRecordConflict
	}
	return true, nil
}

func (c *change) countAnswer(ctx context.Context, a dbgen.Approval, body protocol.ApprovalResolvedBody) error {
	d := c.segmentCounts(*a.SegmentID)
	d.Awaiting--
	if body.Outcome == "expired" {
		d.Expired++
		return nil
	}
	rows, err := c.tx.ListTimelineRecords(ctx, []int64{a.RecordID})
	if err != nil {
		return fmt.Errorf("read approval choices: %w", err)
	}
	var question protocol.ApprovalRequestedBody
	if len(rows) != 1 || json.Unmarshal(rows[0].Body, &question) != nil {
		return ErrRecordConflict
	}
	var kind protocol.ApprovalOptionKind
	for _, option := range question.Options {
		if body.OptionID == nil || option.OptionID != *body.OptionID {
			continue
		}
		if kind != "" {
			return nil
		}
		kind = option.Kind
	}
	switch kind {
	case "allow_once", "allow_always":
		d.Approved++
	case "reject_once", "reject_always":
		d.Rejected++
	}
	return nil
}
