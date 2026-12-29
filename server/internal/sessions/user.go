package sessions

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// This file is what the user changes in a session itself. What becomes of turns
// and approvals is in turns.go.

// rename gives the session a title by the rule of names.Check, and returns it as it
// is then.
func (s *Service) rename(ctx context.Context, sessionID, title string) (protocol.Session, error) {
	title, err := names.Check(title)
	if err != nil {
		return protocol.Session{}, err
	}
	var changed *change
	err = s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, _ dbgen.Session) error {
		changed = c
		return c.setTitle(ctx, title)
	})
	if err != nil {
		return protocol.Session{}, err
	}
	return *changed.shown, nil
}

// changeOption changes one of the options of the session, and returns the session as
// it is then. The machine changes it, as others can change with it, and says whether
// there is such a value. It can do so once the agent has the session. Until then the
// choice is only stored, for the first prompt; if that is on its way, the error is
// turn_in_progress.
func (s *Service) changeOption(ctx context.Context, sessionID string, option protocol.OptionID, value string) (protocol.Session, error) {
	var running *commands.Running
	err := s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		if before.NativeSessionID == nil {
			active, err := c.activeTurn(ctx)
			if err != nil {
				return err
			}
			if active != nil {
				return apierr.New(protocol.ErrorCodeTurnInProgress, "the first turn is starting")
			}
			// The turn can have ended before the first prompt's result arrived.
			if err := c.checkNativeID(ctx, before); err != nil {
				return err
			}
			return c.chooseOption(ctx, option, value)
		}
		place, err := c.place(ctx)
		if err != nil {
			return err
		}
		chosen, err := optionsForCommand(ctx, c.tx, sessionID, false)
		if err != nil {
			return err
		}
		running, err = s.commands.Start(ctx, c.tx, place.MachineID, &sessionID, protocol.CommandKindSetOption, protocol.SetOptionParams{
			SessionID: sessionID, Agent: protocol.AgentKind(before.Agent), Cwd: place.Path, NativeSessionID: *before.NativeSessionID,
			Options: chosen, Option: option, Value: value,
		})
		return err
	})
	if err != nil {
		return protocol.Session{}, err
	}
	if running != nil {
		if _, err := running.Wait(ctx); err != nil { // setOptionEnded has stored the result
			return protocol.Session{}, notChanged(err, sessionID, running.ID())
		}
	}
	// The change is made, so not even a stop of the server keeps this back.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.options.Timeout)
	defer cancel()
	session, err := s.Get(ctx, sessionID)
	var known *apierr.Error
	if err != nil && !errors.As(err, &known) {
		// Not a 500, see notChanged.
		slog.Error("an option is changed, but the session cannot be read", "session", sessionID, "error", logsafe.Error(err))
		return protocol.Session{}, apierr.OutcomeUnknown()
	}
	return session, err
}

// notChanged returns what the user is told when a set_option has not ended well.
//
// A machine that has failed at it may have changed the option all the same, or do so
// later: it does not wait for its agent for ever, and the server may not understand its
// result, or be unable to store it. The page repeats a request that was answered with a
// 500. The option would be changed a second time then, although somebody else can have
// changed it since. So the user is told that nobody knows, and that answer is kept.
func notChanged(err error, sessionID, commandID string) error {
	var known *apierr.Error
	if errors.As(err, &known) && (known.Code == protocol.ErrorCodeInternal || known.Code == protocol.ErrorCodeStorageError) {
		slog.Error("an option may be changed, although the machine reports a failure",
			"session", sessionID, "command", commandID, "code", known.Code)
		return apierr.OutcomeUnknown()
	}
	return err
}

// setTitle stores a title that the user has chosen. From then on, the agent does
// not change it any more.
func (c *change) setTitle(ctx context.Context, title string) error {
	if err := c.tx.SetSessionTitle(ctx, dbgen.SetSessionTitleParams{ID: c.sessionID, Title: &title}); err != nil {
		return fmt.Errorf("change the title of the session: %w", err)
	}
	c.session = true
	return nil
}

// chooseOption stores a choice of the user without telling the machine, which gets
// it with the next prompt.
func (c *change) chooseOption(ctx context.Context, option protocol.OptionID, value string) error {
	err := c.tx.ChooseSessionOption(ctx, dbgen.ChooseSessionOptionParams{ID: c.sessionID, Option: string(option), Value: value})
	if err != nil {
		return fmt.Errorf("change the chosen options of the session: %w", err)
	}
	c.session = true
	return nil
}
