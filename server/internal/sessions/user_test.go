//go:build integration

package sessions_test

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

func requireCode(t *testing.T, code protocol.ErrorCode, err error) {
	t.Helper()
	var refused *apierr.Error
	require.ErrorAs(t, err, &refused)
	require.Equal(t, code, refused.Code)
}

// byUser changes the session as a request of the user does.
func (s *site) byUser(fn func(context.Context, *sessions.Change) error) error {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return s.sessions.WriteForUser(ctx, s.session, func(ctx context.Context, c *sessions.Change, _ dbgen.Session) error { return fn(ctx, c) })
}

func TestStartTurn_IsShownWithItsMessage_AndOnlyOneIsInProgress(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.pass(time.Minute)
	var turn string
	start := func(ctx context.Context, c *sessions.Change) (err error) {
		turn, err = c.StartTurn(ctx, "a secret <question>")
		return err
	}
	assert.Equal(t, []string{"record user_message", "turn running", "session running"},
		s.pushes(func() { require.NoError(t, s.byUser(start)) }))
	assert.Equal(t, []string{"- user_message"}, s.stored())
	shown := last[protocol.RecordPush](s).Record
	assert.Equal(t, turn, shown.TurnID)
	assert.Equal(t, protocol.FormatTime(s.clock()), shown.At)
	assert.JSONEq(t, `{"text":"a secret <question>"}`, string(shown.Body))
	assert.True(t, s.clock().Equal(s.turn(turn).StartedAt))
	assert.True(t, s.clock().Equal(s.row().UpdatedAt), "it sorts the session before the others")

	first := turn
	assert.Empty(t, s.pushes(func() { requireCode(t, protocol.ErrorCodeTurnInProgress, s.byUser(start)) }))
	assert.Equal(t, 1, s.number(`SELECT count(*) FROM turn`))
	s.report(ended(1, first, "completed"))
	require.NoError(t, s.byUser(start))
	assert.Equal(t, 2, last[protocol.TurnPush](s).Turn.Index)
}

func TestOccupyApproval_OnlyOneCommandAnswersIt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.startTurn()
	s.report(requested(1, turn, "a1"), requested(2, turn, "a2"), expired(3, turn, "a2"), requested(4, turn, "a4"))
	occupy := func(approvalID, commandID string) error {
		return s.byUser(func(ctx context.Context, c *sessions.Change) error {
			return c.OccupyApproval(ctx, approvalID, commandID)
		})
	}
	assert.Empty(t, s.pushes(func() { require.NoError(t, occupy("a1", "c1")) }), "it is pending until the machine says otherwise")
	for _, id := range []string{"a1", "a2", "a3"} { // taken, resolved, unknown
		requireCode(t, protocol.ErrorCodeApprovalNotPending, occupy(id, "c2"))
	}
	assert.Equal(t, "c1", *s.approval("a1").AnswerCommandID)
	assert.Equal(t, "pending", s.approval("a1").Status)
	assert.Nil(t, s.approval("a2").AnswerCommandID)

	// The approvals of another session are others.
	s.session = s.addSession(s.machine.id)
	s.report(requested(1, ids.New(), "a1"))
	require.NoError(t, occupy("a1", "c3"))
	requireCode(t, protocol.ErrorCodeApprovalNotPending, occupy("a4", "c4"))
}

func TestSetTitle_IsShown_AndStaysWhatTheUserHasChosen(t *testing.T) {
	s := newSite(t, sessions.Options{})
	assert.Equal(t, []string{"session idle"}, s.pushes(func() {
		require.NoError(t, s.byUser(func(ctx context.Context, c *sessions.Change) error { return c.SetTitle(ctx, "a secret of the user") }))
	}))
	title := "a secret of the agent"
	assert.Empty(t, s.pushes(func() { require.NoError(t, s.info(protocol.SessionInfo{SessionID: s.session, Title: &title})) }))
	assert.Equal(t, "a secret of the user", *s.row().Title)
}

func TestChooseOption_IsShown_AndLeavesTheOthers(t *testing.T) {
	s := newSite(t, sessions.Options{})
	choose := func(option protocol.OptionID, value string) {
		require.NoError(t, s.byUser(func(ctx context.Context, c *sessions.Change) error { return c.ChooseOption(ctx, option, value) }))
	}
	choose("model", "m1")
	choose("effort", "high")
	assert.Equal(t, []string{"session idle"}, s.pushes(func() { choose("model", `m"2`) }))
	assert.JSONEq(t, `{"model":"m\"2","effort":"high"}`, string(s.row().ChosenOptions))
	model, effort := `m"2`, "high"
	assert.Equal(t, protocol.ChosenOptions{Model: &model, Effort: &effort}, last[protocol.SessionPush](s).Session.ChosenOptions)
}

func TestWriteForUser_NoSuchSession(t *testing.T) {
	s := newSite(t, sessions.Options{})
	for _, id := range []string{ids.New(), "secret\x00"} {
		requireCode(t, protocol.ErrorCodeSessionNotFound,
			s.sessions.WriteForUser(t.Context(), id, func(context.Context, *sessions.Change, dbgen.Session) error {
				t.Error("there is nothing to write to")
				return nil
			}))
	}
}

func TestWriteForUser_TheBrowserGoesAway_WhatHasBegunIsDone(t *testing.T) {
	s := newSite(t, sessions.Options{})
	ctx, cancel := context.WithCancel(t.Context())
	assert.Equal(t, []string{"session idle"}, s.pushes(func() {
		require.NoError(t, s.sessions.WriteForUser(ctx, s.session, func(ctx context.Context, c *sessions.Change, before dbgen.Session) error {
			assert.Nil(t, before.Title)
			cancel()
			return c.SetTitle(ctx, "a secret title")
		}))
	}))
	assert.Equal(t, "a secret title", *s.row().Title)

	s.inSession(func(context.Context, *store.Tx) error { // somebody else has it
		err := s.sessions.WriteForUser(ctx, s.session, func(context.Context, *sessions.Change, dbgen.Session) error {
			t.Error("begins although nobody waits for it")
			return nil
		})
		assert.ErrorIs(t, err, context.Canceled)
		return nil
	})
}
