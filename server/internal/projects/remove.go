package projects

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// Remove deletes the project with its sessions, one after the other, each as if it
// were removed by itself. Nothing in the directory is touched. Meanwhile the project
// gets no new sessions. If it fails, the project stays, without the sessions that are
// removed by then, and can be removed again. If its machine is being removed, the error
// is machine_not_found.
//
// Once it has begun, it does not stop when the client goes away. While a project is
// being removed, further calls for it wait for that run and return its result.
func (s *Service) Remove(ctx context.Context, id string) error {
	if !ids.Valid(id) {
		return apierr.ProjectNotFound()
	}
	return s.removals.Do(ctx, id, func(ctx context.Context) error { return s.remove(ctx, id) })
}

func (s *Service) remove(ctx context.Context, id string) error {
	// Otherwise somebody who keeps creating sessions could keep this going for ever.
	defer s.sessions.CloseProject(id)()
	for {
		left, err := s.sessions.SessionsOf(ctx, id)
		if err != nil {
			return err
		}
		for _, sessionID := range left {
			err := s.sessions.Remove(ctx, sessionID)
			var refused *apierr.Error
			if errors.As(err, &refused) && refused.Code == protocol.ErrorCodeSessionNotFound {
				continue // somebody else has removed it
			}
			if err != nil {
				return fmt.Errorf("remove a session of the project: %w", err)
			}
		}
		// Not empty if a session was being created when the project was closed. That
		// can only be so for as long as it takes to create one.
		deleted, err := s.deleteEmpty(ctx, id)
		if deleted || err != nil {
			return err
		}
	}
}

// deleteEmpty deletes the project if it has no sessions. Those that are removed do
// not count: what is still there of their data goes with the project.
func (s *Service) deleteEmpty(ctx context.Context, id string) (deleted bool, err error) {
	err = s.store.TxToEnd(ctx, s.deleteTimeout, func(ctx context.Context, tx *store.Tx) error {
		if err := keepMachineOf(ctx, tx, id); err != nil {
			return err
		}
		// Whoever creates a session keeps the project, so this waits for them.
		found, err := tx.LockProject(ctx, id)
		if err != nil {
			return fmt.Errorf("lock the project: %w", err)
		}
		if found == 0 {
			return apierr.ProjectNotFound()
		}
		used, err := tx.HasSessions(ctx, id)
		if err != nil {
			return fmt.Errorf("look for sessions of the project: %w", err)
		}
		if used {
			return nil
		}
		if err := tx.DeleteProject(ctx, id); err != nil {
			return fmt.Errorf("delete the project: %w", err)
		}
		deleted = true
		tx.AfterCommit(func() { slog.Info("a project has been removed", "project", id) })
		return nil
	})
	return deleted && err == nil, err
}
