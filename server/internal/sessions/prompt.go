package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// This file is what the user does in a session: prompts, cancelling, and answers to
// approvals. Each creates its command in the transaction that changes the session.
// So of two at the same time only one succeeds, and if the command cannot be
// created, as the machine is offline, nothing has happened.

// place is where the session is worked on.
func (c *change) place(ctx context.Context) (dbgen.GetSessionPlaceRow, error) {
	place, err := c.tx.GetSessionPlace(ctx, c.sessionID)
	if err != nil {
		return place, fmt.Errorf("read the project of the session: %w", err)
	}
	return place, nil
}

// A prompt applies all its options. A set_option does too if it needs to reopen
// the agent. Neither should undo a change already on its way to the machine.
func optionsForCommand(ctx context.Context, tx *store.Tx, sessionID string, resending bool) (protocol.ChosenOptions, error) {
	stored, err := tx.GetOptionsForCommand(ctx, dbgen.GetOptionsForCommandParams{ID: sessionID, Resending: resending})
	if err != nil {
		return protocol.ChosenOptions{}, fmt.Errorf("read the options for a command: %w", err)
	}
	// The edge connection is online just before it reports which choices it
	// applied. In that interval neither the old nor the requested mode is safe.
	if !resending && stored.ReconcilingMode {
		return protocol.ChosenOptions{}, apierr.New(protocol.ErrorCodeMachineOffline, "the machine is still confirming the permission mode")
	}
	return chosenOptions(stored.Options)
}

// A second page can change the permission mode after the user clicks Send.
// Check the options of the actual command, including changes still on their
// way to the machine, inside the transaction that starts the turn.
func checkExpectedOptions(expected *protocol.ChosenOptions, actual protocol.ChosenOptions) error {
	if expected == nil { // Older clients send just the text.
		return nil
	}
	for _, field := range []struct {
		option    protocol.OptionID
		want, got *string
	}{
		{protocol.OptionIDMode, expected.Mode, actual.Mode},
		{protocol.OptionIDModel, expected.Model, actual.Model},
		{protocol.OptionIDEffort, expected.Effort, actual.Effort},
	} {
		if sameValue(field.want, field.got) {
			continue
		}
		return &apierr.Error{
			Code: protocol.ErrorCodeOptionInvalid, Option: &field.option,
			Message: "the session options have changed",
		}
	}
	return nil
}

// prompt starts a turn with a message of the user. The errors for the user are
// those of checkNativeID, startTurn and commands.Create.
func (s *Service) prompt(ctx context.Context, sessionID string, req protocol.PromptRequest) (protocol.PromptResponse, error) {
	text := req.Text
	if strings.TrimSpace(text) == "" {
		return protocol.PromptResponse{}, apierr.New(protocol.ErrorCodeInvalidRequest, "the message is empty")
	}
	var response protocol.PromptResponse
	err := s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		if err := c.checkNativeID(ctx, before); err != nil {
			return err
		}
		started, err := c.startTurn(ctx, text)
		if err != nil {
			return err
		}
		place, err := c.place(ctx)
		if err != nil {
			return err
		}
		options, err := optionsForCommand(ctx, c.tx, sessionID, false)
		if err != nil {
			return err
		}
		if err := checkExpectedOptions(req.ExpectedOptions, options); err != nil {
			return err
		}
		var track *bool
		if s.trackTools {
			if err := c.setToolMode(ctx, started, "pending"); err != nil {
				return err
			}
			track = &s.trackTools
		}
		response.TurnID = started.ID
		response.CommandID, err = s.commands.Create(ctx, c.tx, place.MachineID, &sessionID, protocol.CommandKindPrompt, protocol.PromptParams{
			SessionID: sessionID, TurnID: started.ID, Text: text, Agent: protocol.AgentKind(before.Agent), Cwd: place.Path,
			NativeSessionID: before.NativeSessionID, Options: options, LastSeq: int(before.LastSeq), TrackTools: track,
		})
		return err
	})
	return response, err
}

// checkNativeID returns turn_in_progress while the native id of the session is on its
// way. It comes with the result of the first prompt, which can be later than the end
// of the turn, as after a reconnect. Another prompt without it would begin a new
// session of the agent, which knows nothing of the first turn.
func (c *change) checkNativeID(ctx context.Context, session dbgen.Session) error {
	if session.NativeSessionID != nil {
		return nil
	}
	open, err := c.tx.HasOpenPrompt(ctx, c.sessionID)
	if err != nil {
		return fmt.Errorf("look for the first prompt of the session: %w", err)
	}
	if open {
		return apierr.New(protocol.ErrorCodeTurnInProgress, "the first turn is not settled yet")
	}
	return nil
}

// Cancel only the turn the page saw. A delayed request for a turn that has
// ended must not cancel a newer one. Only old clients omit the turn id.
func (s *Service) cancel(ctx context.Context, sessionID string, expectedTurnID *string) (accepted protocol.CommandAccepted, err error) {
	err = s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, _ dbgen.Session) error {
		active, err := c.activeTurn(ctx)
		if err != nil {
			return err
		}
		if active == nil || (expectedTurnID != nil && active.ID != *expectedTurnID) {
			return apierr.New(protocol.ErrorCodeNoTurnInProgress, "the requested turn is not in progress")
		}
		place, err := c.place(ctx)
		if err != nil {
			return err
		}
		accepted.CommandID, err = s.commands.Create(ctx, c.tx, place.MachineID, &sessionID, protocol.CommandKindCancel,
			protocol.CancelParams{SessionID: sessionID, TurnID: active.ID})
		return err
	})
	return accepted, err
}

// answer gives the machine the answer to an approval. It stays pending until the
// machine says that the agent has got it.
func (s *Service) answer(ctx context.Context, sessionID, approvalID, optionID string, expectedTurn *string) (any, error) {
	var accepted protocol.CommandAccepted
	var claim *change
	err := s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, _ dbgen.Session) error {
		if err := c.checkAnswer(ctx, approvalID, optionID, expectedTurn); err != nil {
			return err
		}
		place, err := c.place(ctx)
		if err != nil {
			return err
		}
		accepted.CommandID, err = s.commands.Create(ctx, c.tx, place.MachineID, &sessionID, protocol.CommandKindAnswerApproval,
			protocol.AnswerApprovalParams{SessionID: sessionID, ApprovalID: approvalID, OptionID: optionID})
		if err != nil {
			return err
		}
		claim = c
		return c.occupyApproval(ctx, approvalID, accepted.CommandID)
	})
	if err != nil || expectedTurn == nil {
		return accepted, err
	}
	// publishRevision assigned this revision under the same lock that
	// claimed the card. The command may already have been released.
	return protocol.AnswerApprovalResponseV2{
		View: 2, Epoch: s.epoch, CommandID: protocol.ToolIdentifier(accepted.CommandID),
		ClaimedRevision: protocol.PositiveLong(strconv.FormatInt(claim.revision, 10)),
	}, nil
}

// checkAnswer checks that there is such an approval, with such an option. Whether
// it can still be answered is for occupyApproval to say.
func (c *change) checkAnswer(ctx context.Context, approvalID, optionID string, expectedTurn *string) error {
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
	if approval.ApprovalID != approvalID || approval.Status != "pending" {
		return unknown
	}
	if expectedTurn != nil {
		if approval.TurnID != *expectedTurn {
			return unknown
		}
		active, err := c.activeTurn(ctx)
		if err != nil {
			return err
		}
		if active == nil || active.ID != *expectedTurn {
			return unknown
		}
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
		// Check the entire approval before accepting even a unique option.
		// A repeated id can stand for both permission and refusal.
		seen := make(map[string]struct{}, len(body.Options))
		for _, option := range body.Options {
			if _, duplicate := seen[option.OptionID]; duplicate {
				return apierr.New(protocol.ErrorCodeInvalidRequest, "the approval contains duplicate option ids")
			}
			seen[option.OptionID] = struct{}{}
		}
		if _, ok := seen[optionID]; ok {
			return nil
		}
	}
	return apierr.New(protocol.ErrorCodeInvalidRequest, "the approval has no such option")
}
