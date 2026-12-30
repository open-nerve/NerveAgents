package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// This file is what the outcomes of the commands mean for the sessions, and which
// commands are still wanted when a machine has not got them. All of it runs in the
// transactions of package commands, which have the session locked.

func (s *Service) followCommands() {
	s.follow(protocol.CommandKindPrompt, (*change).promptEnded)
	s.follow(protocol.CommandKindCancel, (*change).cancelEnded)
	s.follow(protocol.CommandKindAnswerApproval, (*change).answerEnded)
	s.follow(protocol.CommandKindSetOption, (*change).setOptionEnded)
	s.commands.OnFinished(protocol.CommandKindCloseSession, closeEnded)

	s.commands.BeforeResend(protocol.CommandKindPrompt, promptWanted)
	s.commands.BeforeResend(protocol.CommandKindAnswerApproval, answerWanted)
	s.commands.BeforeResend(protocol.CommandKindSetOption, setOptionWanted)
}

func (s *Service) follow(kind protocol.CommandKind, fn func(*change, context.Context, dbgen.Command, commands.Outcome) error) {
	s.commands.OnFinished(kind, func(ctx context.Context, tx *store.Tx, cmd dbgen.Command, o commands.Outcome) error {
		if cmd.SessionID == nil {
			return errors.New("a command that concerns a session was created without it")
		}
		c := s.change(tx, *cmd.SessionID)
		if err := fn(c, ctx, cmd, o); err != nil {
			return err
		}
		return c.publish(ctx)
	})
}

// paramsOf reads the parameters of a command, which the server has written itself.
func paramsOf[T any](cmd dbgen.Command) (T, error) {
	var params T
	if err := json.Unmarshal(cmd.Params, &params); err != nil {
		return params, fmt.Errorf("decode the parameters of a command: %T", err)
	}
	return params, nil
}

// promptEnded ends a turn that has not begun. One that has begun is ended by the
// machine.
func (c *change) promptEnded(ctx context.Context, cmd dbgen.Command, o commands.Outcome) error {
	params, err := paramsOf[protocol.PromptParams](cmd)
	if err != nil {
		return err
	}
	t, err := c.turn(ctx, params.TurnID)
	if err != nil || t == nil {
		return err
	}
	if t.SessionID != c.sessionID || params.SessionID != c.sessionID {
		return ErrRecordConflict
	}
	if o.Status == protocol.CommandStatusDone {
		var result protocol.PromptResult
		if err := json.Unmarshal(o.Result, &result); err != nil {
			return fmt.Errorf("decode the result of a prompt: %T", err)
		}
		if err := c.attachThread(ctx, t, cmd.ID, result.NativeSessionID); err != nil {
			return err
		}
		if t.hasEnd && t.ToolMode == "pending" {
			return c.markGap(ctx, t.ID)
		}
		return nil
	}
	// An id can be known even when the driver did not confirm delivery.
	// The original command is authoritative on a resume. A late report can
	// supply evidence to this turn but cannot switch the current session.
	if o.PromptBinding != "" && params.TrackTools != nil && *params.TrackTools &&
		toolID.MatchString(o.PromptBinding) && (params.NativeSessionID == nil || *params.NativeSessionID == o.PromptBinding) {
		if err := c.attachThread(ctx, t, cmd.ID, o.PromptBinding); err != nil {
			return err
		}
	}
	t.unstarted = o.Status == protocol.CommandStatusUndelivered || o.Err.Code != protocol.ErrorCodeCommandResultUnknown
	if t.hasEnd {
		if t.ToolMode == "pending" {
			if !t.unstarted {
				return c.markGap(ctx, t.ID)
			}
			// The end was visible while its prompt was unsettled. We
			// can now distinguish unstarted from pending, even though
			// neither the end nor the legacy turn status changed.
			t.coverage = t.coverage || !t.ToolIncomplete
		}
		return nil
	}
	// The user has cancelled it before the agent got it, or before the machine did.
	cancelled := o.Err.Code == protocol.ErrorCodeNoTurnInProgress
	if o.Status == protocol.CommandStatusUndelivered {
		if cancelled, err = hasUserCancelled(ctx, c.tx, c.sessionID, params.TurnID); err != nil {
			return err
		}
	}
	if cancelled {
		return c.concludeTurn(ctx, t, protocol.TurnEndReasonCancelled)
	}
	notice, err := c.written(kindNotice, protocol.NoticeBody{Code: o.Err.Code, Message: o.Err.Message, Option: o.Err.Option})
	if err != nil {
		return err
	}
	if _, err := c.addRecord(ctx, t, notice); err != nil {
		return err
	}
	return c.concludeTurn(ctx, t, protocol.TurnEndReasonFailed)
}

// Late prompt results complete evidence on their original turn only.
func (c *change) attachThread(ctx context.Context, t *turn, commandID, nativeSessionID string) error {
	if err := c.bindPrompt(ctx, t, nativeSessionID); err != nil {
		return err
	}
	if err := c.tx.SetNativeSessionID(ctx, dbgen.SetNativeSessionIDParams{ID: c.sessionID, NativeSessionID: nativeSessionID, CommandID: commandID}); err != nil {
		return fmt.Errorf("store the native id of the session: %w", err)
	}
	return nil
}

// promptWanted says no if the prompt would start a turn that is over, or that the
// user has cancelled: the cancel would get to the machine first, or has already.
func promptWanted(ctx context.Context, tx *store.Tx, cmd *dbgen.Command) (bool, error) {
	params, err := paramsOf[protocol.PromptParams](*cmd)
	if err != nil {
		return false, err
	}
	t, err := tx.GetTurn(ctx, params.TurnID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read the turn of a prompt: %w", err)
	}
	if t.HasEnd {
		return false, nil
	}
	cancelled, err := hasUserCancelled(ctx, tx, t.Turn.SessionID, params.TurnID)
	if err != nil || cancelled {
		return false, err
	}
	// Nobody can change the options during the first prompt. Reports from
	// a previously opened adapter cannot supersede that first choice.
	if params.NativeSessionID == nil {
		return true, nil
	}
	return resendWithOptions(ctx, tx, cmd, params.Options)
}

func hasUserCancelled(ctx context.Context, tx *store.Tx, sessionID, turnID string) (bool, error) {
	found, err := tx.HasUserCancelled(ctx, dbgen.HasUserCancelledParams{SessionID: sessionID, TurnID: turnID})
	if err != nil {
		return false, fmt.Errorf("look for a cancel of the turn: %w", err)
	}
	return found, nil
}

// cancelEnded ends a turn that the machine does not know, as it or the server has
// lost its data. After any other outcome the machine ends it, or the user can
// cancel once more.
//
// So it is while the prompt is still with the machine, which can have looked at the
// cancel first, and starts the turn all the same.
func (c *change) cancelEnded(ctx context.Context, cmd dbgen.Command, o commands.Outcome) error {
	if o.Err == nil || o.Err.Code != protocol.ErrorCodeNoTurnInProgress {
		return nil
	}
	params, err := paramsOf[protocol.CancelParams](cmd)
	if err != nil {
		return err
	}
	t, err := c.turn(ctx, params.TurnID)
	if err != nil || t == nil || t.hasEnd {
		return err
	}
	sent, err := c.tx.IsPromptSent(ctx, dbgen.IsPromptSentParams{SessionID: c.sessionID, TurnID: params.TurnID})
	if err != nil {
		return fmt.Errorf("look for the prompt of the turn: %w", err)
	}
	if sent {
		return nil
	}
	return c.concludeTurn(ctx, t, protocol.TurnEndReasonInterrupted)
}

// answerEnded lets the user answer again if this answer has not been given. If it
// has, the machine reports an approval_resolved.
func (c *change) answerEnded(ctx context.Context, cmd dbgen.Command, o commands.Outcome) error {
	if o.Status == protocol.CommandStatusDone {
		return nil
	}
	released, err := c.tx.ReleaseApproval(ctx, dbgen.ReleaseApprovalParams{SessionID: c.sessionID, CommandID: cmd.ID})
	if err != nil {
		return fmt.Errorf("release an approval: %w", err)
	}
	c.approvals = append(c.approvals, released...)
	c.changed.Cards = append(c.changed.Cards, released...)
	return nil
}

func answerWanted(ctx context.Context, tx *store.Tx, cmd *dbgen.Command) (bool, error) {
	params, err := paramsOf[protocol.AnswerApprovalParams](*cmd)
	if err != nil {
		return false, err
	}
	approval, err := tx.GetApproval(ctx, dbgen.GetApprovalParams{SessionID: params.SessionID, ApprovalID: params.ApprovalID})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read the approval of an answer: %w", err)
	}
	return approval.Status == string(protocol.ApprovalStateStatusPending) && approval.ApprovalID == params.ApprovalID && approval.AnswerCommandID != nil && *approval.AnswerCommandID == cmd.ID, nil
}

func (c *change) setOptionEnded(ctx context.Context, _ dbgen.Command, o commands.Outcome) error {
	if o.Status != protocol.CommandStatusDone {
		return nil
	}
	var result protocol.SetOptionResult
	if err := json.Unmarshal(o.Result, &result); err != nil {
		return fmt.Errorf("decode the result of a set_option: %T", err)
	}
	return c.setOptions(ctx, result.Options)
}

// setOptionWanted says no if the user has changed the same option since: the older
// choice would replace the newer one.
func setOptionWanted(ctx context.Context, tx *store.Tx, cmd *dbgen.Command) (bool, error) {
	params, err := paramsOf[protocol.SetOptionParams](*cmd)
	if err != nil {
		return false, err
	}
	changed, err := tx.IsOptionChangedLater(ctx, dbgen.IsOptionChangedLaterParams{
		SessionID: params.SessionID, ID: cmd.ID, Option: string(params.Option),
	})
	if err != nil {
		return false, fmt.Errorf("look for later changes of the option: %w", err)
	}
	if changed {
		return false, nil
	}
	return resendWithOptions(ctx, tx, cmd, params.Options)
}

// Only the options change. Keep the same command id, message, turn and
// requested edit, and never resend a command reported as running or seen.
func resendWithOptions(ctx context.Context, tx *store.Tx, cmd *dbgen.Command, options protocol.ChosenOptions) (bool, error) {
	if cmd.SessionID == nil {
		return false, errors.New("a command to resend has no session")
	}
	current, err := optionsForCommand(ctx, tx, *cmd.SessionID, true)
	if err != nil {
		return false, err
	}
	// The mode change that a prompt relied on may have expired while the
	// prompt itself is still in time. Never silently fall back to another
	// permission mode. A later, explicit edit is allowed to change it.
	if cmd.Kind == string(protocol.CommandKindPrompt) && !sameValue(options.Mode, current.Mode) {
		if current.Mode == nil {
			return false, nil
		}
		later, err := tx.IsModeChosenLater(ctx, dbgen.IsModeChosenLaterParams{
			SessionID: *cmd.SessionID, ID: cmd.ID, Mode: *current.Mode,
		})
		if err != nil {
			return false, fmt.Errorf("look for a later permission change: %w", err)
		}
		if !later {
			return false, nil
		}
	}
	if sameValue(options.Mode, current.Mode) && sameValue(options.Model, current.Model) && sameValue(options.Effort, current.Effort) {
		return true, nil
	}
	encoded, err := json.Marshal(current)
	if err != nil {
		return false, fmt.Errorf("encode current options: %T", err)
	}
	cmd.Params, err = tx.RefreshCommandOptions(ctx, dbgen.RefreshCommandOptionsParams{ID: cmd.ID, Options: encoded})
	if err != nil {
		return false, fmt.Errorf("store the options of a command before resending: %w", err)
	}
	return true, nil
}

func sameValue(a, b *string) bool {
	return a == b || a != nil && b != nil && *a == *b
}

// closeEnded forgets a deleted session once the machine has closed it. Otherwise
// ClearTombstones tries again after the next connection.
func closeEnded(ctx context.Context, tx *store.Tx, cmd dbgen.Command, o commands.Outcome) error {
	if o.Status != protocol.CommandStatusDone {
		return nil
	}
	params, err := paramsOf[protocol.CloseSessionParams](cmd)
	if err != nil {
		return err
	}
	err = tx.DeleteTombstone(ctx, dbgen.DeleteTombstoneParams{SessionID: params.SessionID, MachineID: cmd.MachineID})
	if err != nil {
		return fmt.Errorf("forget a deleted session: %w", err)
	}
	return nil
}

// ClearTombstones tells the machine to close the sessions that were deleted without
// it having done so, except for those that it is about to close. It has to be
// called when the open commands are settled with the machine after a connection has
// begun, and not in a transaction; Remove calls it too. That the machine is offline
// again, or removed, is no error. After an error the connection has to be closed.
func (s *Service) ClearTombstones(ctx context.Context, machineID string) error {
	reading, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	left, err := s.store.Read().ListSessionsToClose(reading, machineID)
	if err != nil {
		return fmt.Errorf("list the deleted sessions of a machine: %w", err)
	}
	for _, id := range left {
		err := s.store.TxToEnd(ctx, s.options.Timeout, func(ctx context.Context, tx *store.Tx) error {
			// Without the session, which is gone.
			_, err := s.commands.Create(ctx, tx, machineID, nil, protocol.CommandKindCloseSession, protocol.CloseSessionParams{SessionID: id})
			return err
		})
		var refused *apierr.Error
		switch {
		case errors.As(err, &refused):
			return nil // the next connection tries again, if there is one
		case store.IsContentError(err):
			slog.Error("a deleted session cannot be closed", "machine", machineID, "session", id, "error", logsafe.Error(err))
		case err != nil:
			return fmt.Errorf("close a deleted session: %w", err)
		}
	}
	return nil
}
