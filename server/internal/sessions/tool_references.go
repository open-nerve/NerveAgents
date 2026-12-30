package sessions

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// The original prompt or an explicit scope supplies this turn’s thread.
// An older outcome must never redirect calls to the session's current thread.
var toolID = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$`)

func (c *change) threadFor(ctx context.Context, t *turn) (*string, error) {
	if t.checkedThread {
		return t.thread, nil
	}
	thread, err := c.tx.TurnThread(ctx, dbgen.TurnThreadParams{SessionID: c.sessionID, TurnID: t.ID})
	if err != nil {
		return nil, fmt.Errorf("read original prompt binding: %w", err)
	}
	t.checkedThread = true
	if toolID.MatchString(thread) {
		t.thread = &thread
	}
	return t.thread, nil
}

func (c *change) bindPrompt(ctx context.Context, t *turn, thread string) error {
	if t.ToolMode == "legacy" || !toolID.MatchString(thread) {
		return nil
	}
	if err := c.tx.BindScopes(ctx, dbgen.BindScopesParams{SessionID: c.sessionID, TurnID: t.ID, ThreadID: thread}); err != nil {
		return fmt.Errorf("bind original scopes: %w", err)
	}
	return c.checkThread(ctx, t, thread)
}

func (c *change) checkThread(ctx context.Context, t *turn, thread string) error {
	ids, err := c.tx.OtherThreadCalls(ctx, dbgen.OtherThreadCallsParams{SessionID: c.sessionID, TurnID: t.ID, ThreadID: thread})
	if err != nil {
		return fmt.Errorf("check original thread: %w", err)
	}
	return c.revoke(ctx, ids)
}

func (c *change) confirmScope(ctx context.Context, t *turn, body protocol.ToolScopeBody) error {
	thread, err := c.threadFor(ctx, t)
	if err != nil {
		return err
	}
	scope, observed := string(body.ScopeID), string(body.ThreadID)
	if thread != nil && *thread != observed {
		return ErrRecordConflict
	}
	known, err := c.tx.AddScope(ctx, dbgen.AddScopeParams{SessionID: c.sessionID, TurnID: t.ID, ScopeID: scope, ThreadID: &observed})
	if err != nil {
		return fmt.Errorf("confirm original scope: %w", err)
	}
	if known == nil || *known != observed {
		return ErrRecordConflict
	}
	t.thread = &observed
	ids := make([]string, len(body.TurnIDs))
	for i, id := range body.TurnIDs {
		ids[i] = string(id)
	}
	if err := c.tx.AddScopeTurns(ctx, dbgen.AddScopeTurnsParams{SessionID: c.sessionID, TurnID: t.ID, ScopeID: scope, ThreadID: observed, TurnIds: ids}); err != nil {
		return fmt.Errorf("confirm native turns: %w", err)
	}
	return c.checkThread(ctx, t, observed)
}

func differentTarget(row dbgen.ToolCall, ref *protocol.ToolRef) bool {
	if ref == nil || row.RefState == nil {
		return false
	}
	mismatch := func(a, b *string) bool { return a != nil && b != nil && *a != *b }
	return *row.ScopeID != string(ref.ScopeID) || mismatch(row.ThreadID, (*string)(ref.ThreadID)) ||
		mismatch(row.NativeTurnID, (*string)(ref.NativeTurnID)) || mismatch(row.ItemID, (*string)(ref.ItemID)) || mismatch(row.ItemType, (*string)(ref.ItemType))
}

func invalidate(row *dbgen.ToolCall) {
	if row.RefState == nil || *row.RefState == "conflict" {
		return
	}
	version := min(*row.BindingVersion+1, 9007199254740991)
	state := "conflict"
	row.RefState, row.BindingVersion = &state, &version
}

func (c *change) logConflict(turnID string) {
	c.logLater(slog.LevelWarn, "conflicting tool evidence", "turn", turnID)
}

func (c *change) revoke(ctx context.Context, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	changed, err := c.tx.RevokeToolRefs(ctx, dbgen.RevokeToolRefsParams{SessionID: c.sessionID, IDs: ids})
	if err != nil {
		return fmt.Errorf("revoke conflicting tool references: %w", err)
	}
	c.changed.Calls = append(c.changed.Calls, changed...)
	c.invalidateDetails(changed, "ambiguous")
	return nil
}

// Start with the stored reference. Missing fields cannot erase the known
// target. A newer version can fill it in or revoke it, never replace it.
func (c *change) mergeReference(ctx context.Context, t *turn, row *dbgen.ToolCall, ref *protocol.ToolRef, restored bool) error {
	if ref == nil {
		return nil
	}
	version, state, scope := int64(ref.BindingVersion), string(ref.State), string(ref.ScopeID)
	if row.RefState != nil {
		// Conflict is irreversible. New compatible evidence may still
		// identify *other* rows whose references must also be revoked.
		if *row.RefState == "conflict" {
			state = "conflict"
		}
		if *row.RefState == "confirmed" && state != "confirmed" && state != "conflict" {
			return nil
		}
		if version == *row.BindingVersion && state != *row.RefState {
			invalidate(row)
			return nil
		}
	}
	thread, err := c.threadFor(ctx, t)
	if err != nil {
		return err
	}
	known, err := c.tx.AddScope(ctx, dbgen.AddScopeParams{SessionID: c.sessionID, TurnID: t.ID, ScopeID: scope, ThreadID: thread})
	if err != nil {
		return fmt.Errorf("establish scope: %w", err)
	}
	driver, format := string(ref.Driver), int32(1)
	row.Driver, row.Format, row.ScopeID, row.BindingVersion, row.RefState = &driver, &format, &scope, &version, &state
	if ref.ThreadID != nil {
		row.ThreadID = (*string)(ref.ThreadID)
	}
	if ref.ItemID != nil {
		row.ItemID = (*string)(ref.ItemID)
	}
	if ref.ItemType != nil {
		row.ItemType = (*string)(ref.ItemType)
	}
	if row.ThreadID != nil && (known != nil && *known != *row.ThreadID || thread != nil && *thread != *row.ThreadID) {
		invalidate(row)
		return nil
	}
	if ref.NativeTurnID == nil {
		return nil
	}
	if row.ThreadID == nil {
		return ErrRecordConflict
	}
	binding := dbgen.ScopeTurnKnownParams{
		SessionID: c.sessionID, TurnID: t.ID, ScopeID: scope, ThreadID: *row.ThreadID, NativeTurnID: string(*ref.NativeTurnID),
	}
	member, err := c.tx.ScopeTurnKnown(ctx, binding)
	if err != nil {
		return fmt.Errorf("verify native turn membership: %w", err)
	}
	if !member {
		if !restored {
			restored, err = c.gapAfterTracking(ctx, t)
			if err != nil {
				return err
			}
		}
		if restored {
			return &orphanScope{turnID: t.ID, binding: &binding}
		}
		return ErrRecordConflict
	}
	row.NativeTurnID = (*string)(ref.NativeTurnID)
	if row.ItemID == nil {
		return nil
	}
	others, err := c.tx.OtherClaimants(ctx, dbgen.OtherClaimantsParams{
		SessionID: c.sessionID, RecordID: row.RecordID, ThreadID: row.ThreadID, NativeTurnID: row.NativeTurnID, ItemID: row.ItemID,
	})
	if err != nil {
		return fmt.Errorf("find duplicate native identity: %w", err)
	}
	if len(others) == 0 {
		return nil
	}
	invalidate(row)
	c.logConflict(t.ID)
	var ids []int64
	for _, other := range others {
		if other.RefState != nil && *other.RefState != "conflict" {
			ids = append(ids, other.RecordID)
		}
	}
	return c.revoke(ctx, ids)
}
