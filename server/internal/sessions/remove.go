package sessions

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/stopping"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// Remove deletes a session. It takes two steps, as deleting a long history can take
// minutes, for which nobody must wait who has to do with the session. First it is
// marked as removed: from then on it does not exist any more for anybody, so what
// the machine reports about it is refused at once, and the machine is told to close
// it. Then its data goes, without the session being locked.
//
// The error is about the first step only, for which the user waits as for any other
// write; session_not_found also if the session is removed already, machine_not_found
// if its machine is being removed. If the second step fails, or is cut off as the
// server stops, Sweep tries again. Both are carried out even if the client goes away.
func (s *Service) Remove(ctx context.Context, sessionID string) error {
	var machineID string
	told := false
	err := s.writeUnlessGone(ctx, sessionID, func(ctx context.Context, c *change, _ dbgen.Session) error {
		place, err := c.place(ctx)
		if err != nil {
			return err
		}
		machineID = place.MachineID
		told, err = s.markRemoved(ctx, c, machineID)
		return err
	})
	if err != nil {
		return err
	}
	s.commands.SessionRemoved(sessionID)

	ctx = stopping.Detach(ctx)
	if !told {
		// It was offline. If it has come back before the mark was committed, the
		// ClearTombstones of that connection has not seen it.
		if err := s.ClearTombstones(ctx, machineID); err != nil {
			slog.Error("a removed session is not closed before the next connection",
				"session", sessionID, "machine", machineID, "error", logsafe.Error(err))
		}
	}
	err = s.store.TxToEnd(ctx, s.options.DeleteTimeout, func(ctx context.Context, tx *store.Tx) error {
		_, err := tx.DeleteSession(ctx, sessionID)
		return err
	})
	if err != nil {
		logNotDeleted(sessionID, err)
	}
	return nil
}

// markRemoved is the first step. It returns false if the machine, which has turns
// of the session, could not be told.
func (s *Service) markRemoved(ctx context.Context, c *change, machineID string) (told bool, err error) {
	if err := c.tx.MarkSessionRemoved(ctx, dbgen.MarkSessionRemovedParams{ID: c.sessionID, Now: c.now}); err != nil {
		return false, fmt.Errorf("mark the session as removed: %w", err)
	}
	// They contain its title. And whoever repeats a request has to learn that the
	// session is gone, also while its data is still being deleted.
	if err := c.tx.DeleteIdempotencyKeysOfSession(ctx, c.sessionID); err != nil {
		return false, fmt.Errorf("forget the answers about the session: %w", err)
	}
	publishRemoved(c.tx, c.sessionID)
	if s.details != nil {
		c.tx.AfterCommit(func() { s.details.removeSession(c.sessionID) })
	}
	c.logLater(slog.LevelInfo, "a session has been removed", "machine", machineID)

	known, err := c.tx.HasTurns(ctx, c.sessionID)
	if err != nil {
		return false, fmt.Errorf("look for turns of the session: %w", err)
	}
	if !known {
		return true, nil // the machine has never heard of the session
	}
	err = c.tx.CreateTombstone(ctx, dbgen.CreateTombstoneParams{SessionID: c.sessionID, MachineID: machineID, Now: c.now})
	if err != nil {
		return false, fmt.Errorf("remember to close the session: %w", err)
	}
	// Without the session, with which the command would be deleted.
	_, err = s.commands.Create(ctx, c.tx, machineID, nil, protocol.CommandKindCloseSession, protocol.CloseSessionParams{SessionID: c.sessionID})
	var refused *apierr.Error
	if errors.As(err, &refused) {
		return false, nil // nothing was written; the tombstone stays
	}
	return err == nil, err
}

// Sweep deletes the data of the removed sessions for which that has failed, or was
// cut short when the server stopped, one after the other. It returns when all have
// had their turn, or ctx ends. It can run beside everything else: what somebody else
// is deleting is left to them.
//
// The pages are told again which sessions are gone. Remove has not told them if nobody
// could tell whether its first step was carried out, see store.ErrOutcomeUnknown. To a
// page that knows it already it means nothing.
func (s *Service) Sweep(ctx context.Context) {
	reading, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	left, err := s.store.Read().ListRemovedSessions(reading)
	if err != nil && ctx.Err() == nil {
		slog.Error("cannot look for the data of removed sessions", "error", logsafe.Error(err))
	}
	for _, id := range left {
		if err := s.sweepOne(ctx, id); ctx.Err() != nil {
			return
		} else if err != nil {
			logNotDeleted(id, err)
		}
	}
}

func (s *Service) sweepOne(ctx context.Context, sessionID string) error {
	ctx, cancel := context.WithTimeout(ctx, s.options.DeleteTimeout)
	defer cancel()
	return s.store.Tx(ctx, func(tx *store.Tx) error {
		deleted, err := tx.DeleteSession(ctx, sessionID)
		if deleted > 0 {
			publishRemoved(tx, sessionID)
		}
		return err
	})
}

// publishRemoved tells every page that the session is gone, once tx is committed.
func publishRemoved(tx *store.Tx, sessionID string) {
	tx.Publish(push.Event{Message: protocol.SessionRemovedPush{
		Type: protocol.SessionRemovedPushTypeSessionRemoved, SessionID: sessionID,
	}})
}

func logNotDeleted(sessionID string, err error) {
	slog.Error("the data of a removed session is still there", "session", sessionID, "error", logsafe.Error(err))
}
