package sessions

import (
	"context"
	"errors"
	"fmt"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// Subscribe calls answer with the session as it is now, and with the id of its
// machine. Until answer has returned, nobody can write to the session or push
// anything about it, and its machine cannot be deleted. So a page that is registered
// by answer misses nothing, and gets nothing that is older than its answer. It must
// not take long, and must not call the Service.
//
// If the session is gone, or goes with its machine, the error is session_not_found;
// any other one means that this was not found out. With an error, answer usually was
// not called, but it can have been. Subscribe waits for the session no longer than
// for any other write, and then for the database no longer than that again.
func (s *Service) Subscribe(ctx context.Context, sessionID string, answer func(view protocol.Session, machineID string)) error {
	err := s.writeUnlessGone(ctx, sessionID, func(ctx context.Context, c *change, _ dbgen.Session) error {
		row, err := c.tx.GetSessionWithTurn(ctx, sessionID)
		if err != nil {
			return fmt.Errorf("read the session: %w", err)
		}
		view, err := sessionWithTurnView(row)
		if err != nil {
			return err
		}
		place, err := c.place(ctx)
		if err != nil {
			return err
		}
		// Not after the commit, which would let the machine go.
		answer(view, place.MachineID)
		return nil
	})
	var refused *apierr.Error
	if errors.As(err, &refused) && refused.Code == protocol.ErrorCodeMachineNotFound {
		return apierr.SessionNotFound()
	}
	return err
}
