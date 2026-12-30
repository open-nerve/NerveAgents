package sessions

import (
	"context"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// Change is a change, for tests that do what a request of the user does.
type Change change

// WriteForUser runs fn as such a request is.
func (s *Service) WriteForUser(ctx context.Context, sessionID string, fn func(ctx context.Context, c *Change, before dbgen.Session) error) error {
	return s.writeForUser(ctx, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		return fn(ctx, (*Change)(c), before)
	})
}

// Tx is the transaction, for creating commands.
func (c *Change) Tx() *store.Tx { return c.tx }

// StartTurn returns the id of the turn.
func (c *Change) StartTurn(ctx context.Context, text string) (string, error) {
	t, err := (*change)(c).startTurn(ctx, text)
	if err != nil {
		return "", err
	}
	return t.ID, nil
}

// OccupyApproval is occupyApproval.
func (c *Change) OccupyApproval(ctx context.Context, approvalID, commandID string) error {
	return (*change)(c).occupyApproval(ctx, approvalID, commandID)
}

// SetTitle is setTitle.
func (c *Change) SetTitle(ctx context.Context, title string) error {
	return (*change)(c).setTitle(ctx, title)
}

// ChooseOption is chooseOption.
func (c *Change) ChooseOption(ctx context.Context, option protocol.OptionID, value string) error {
	return (*change)(c).chooseOption(ctx, option, value)
}

// SetTimeout changes how long each access to the database may take.
func (s *Service) SetTimeout(limit time.Duration) { s.options.Timeout = limit }

// SetDeleteTimeout changes how long deleting the data of a session may take.
func (s *Service) SetDeleteTimeout(limit time.Duration) { s.options.DeleteTimeout = limit }

// IsOlder is isOlder.
func IsOlder(version, minimum string) bool { return isOlder(version, minimum) }

// TrackNewTools runs the tracked prompt path in integration tests before
// the product switches both ends to protocol 2.
func (s *Service) TrackNewTools() { s.trackTools = true }
