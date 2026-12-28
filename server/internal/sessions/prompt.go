package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// This file is what the user does in a session: prompts, cancelling, and answers to
// approvals. Each creates its command in the transaction that changes the session.
// So of two at the same time only one succeeds, and if the command cannot be
// created, as the machine is offline, nothing has happened.

// target is where a command for a session goes, and what the machine has to be told
// about the session with it.
type target struct {
	machineID string
	cwd       string
	chosen    protocol.ChosenOptions
}

func (c *change) target(ctx context.Context, session dbgen.Session) (target, error) {
	place, err := c.tx.GetSessionPlace(ctx, session.ID)
	if err != nil {
		return target{}, fmt.Errorf("read the project of the session: %w", err)
	}
	t := target{machineID: place.MachineID, cwd: place.Path}
	if err := json.Unmarshal(session.ChosenOptions, &t.chosen); err != nil {
		return target{}, fmt.Errorf("decode the chosen options of a session: %T", err)
	}
	return t, nil
}

// prompt starts a turn with a message of the user. The errors for the user are
// those of startTurn and of commands.Create.
func (s *Service) prompt(ctx context.Context, sessionID, text string) (protocol.PromptResponse, error) {
	if strings.TrimSpace(text) == "" {
		return protocol.PromptResponse{}, apierr.New(protocol.ErrorCodeInvalidRequest, "the message is empty")
	}
	var response protocol.PromptResponse
	err := s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		started, err := c.startTurn(ctx, text)
		if err != nil {
			return err
		}
		to, err := c.target(ctx, before)
		if err != nil {
			return err
		}
		response.TurnID = started.ID
		response.CommandID, err = s.commands.Create(ctx, c.tx, to.machineID, &sessionID, protocol.CommandKindPrompt, protocol.PromptParams{
			SessionID: sessionID, TurnID: started.ID, Text: text, Agent: protocol.AgentKind(before.Agent), Cwd: to.cwd,
			NativeSessionID: before.NativeSessionID, Options: to.chosen, LastSeq: int(before.LastSeq),
		})
		return err
	})
	return response, err
}

// cancel asks the machine to end the turn in progress. If there is none, the error
// is no_turn_in_progress. Doing it again before the turn has ended is no error.
func (s *Service) cancel(ctx context.Context, sessionID string) (accepted protocol.CommandAccepted, err error) {
	err = s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		active, err := c.activeTurn(ctx)
		if err != nil {
			return err
		}
		if active == nil {
			return apierr.New(protocol.ErrorCodeNoTurnInProgress, "no turn is in progress")
		}
		to, err := c.target(ctx, before)
		if err != nil {
			return err
		}
		accepted.CommandID, err = s.commands.Create(ctx, c.tx, to.machineID, &sessionID, protocol.CommandKindCancel,
			protocol.CancelParams{SessionID: sessionID, TurnID: active.ID})
		return err
	})
	return accepted, err
}

// answer gives the machine the answer to an approval. It stays pending until the
// machine says that the agent has got it.
func (s *Service) answer(ctx context.Context, sessionID, approvalID, optionID string) (accepted protocol.CommandAccepted, err error) {
	err = s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		if err := c.checkAnswer(ctx, approvalID, optionID); err != nil {
			return err
		}
		to, err := c.target(ctx, before)
		if err != nil {
			return err
		}
		accepted.CommandID, err = s.commands.Create(ctx, c.tx, to.machineID, &sessionID, protocol.CommandKindAnswerApproval,
			protocol.AnswerApprovalParams{SessionID: sessionID, ApprovalID: approvalID, OptionID: optionID})
		if err != nil {
			return err
		}
		return c.occupyApproval(ctx, approvalID, accepted.CommandID)
	})
	return accepted, err
}

// checkAnswer checks that there is such an approval, with such an option. Whether
// it can still be answered is for occupyApproval to say.
func (c *change) checkAnswer(ctx context.Context, approvalID, optionID string) error {
	unknown := apierr.New(protocol.ErrorCodeApprovalNotPending, "the session has no such approval")
	if !utf8.ValidString(approvalID) || strings.Contains(approvalID, "\x00") {
		return unknown // the database would refuse the query
	}
	approval, err := c.approval(ctx, approvalID)
	if errors.Is(err, pgx.ErrNoRows) {
		return unknown
	}
	if err != nil {
		return err
	}
	records, err := c.tx.ListTimelineRecords(ctx, []int64{approval.RecordID})
	if err != nil {
		return fmt.Errorf("read the record of an approval: %w", err)
	}
	for _, record := range records {
		var body protocol.ApprovalRequestedBody
		if err := json.Unmarshal(record.Body, &body); err != nil {
			return fmt.Errorf("decode the body of an approval: %T", err)
		}
		if slices.ContainsFunc(body.Options, func(option protocol.ApprovalOption) bool { return option.OptionID == optionID }) {
			return nil
		}
	}
	return apierr.New(protocol.ErrorCodeInvalidRequest, "the approval has no such option")
}
