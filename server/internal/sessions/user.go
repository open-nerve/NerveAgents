package sessions

import (
	"context"
	"fmt"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// This file is what the user changes in a session itself. What becomes of turns
// and approvals is in turns.go.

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
