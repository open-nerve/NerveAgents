//go:build integration

package sessions_test

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func cancelBody(id string) string {
	return encoded(protocol.CancelRequest{ExpectedTurnID: id})
}

func TestCancelRequest_OnlyTheSpecifiedTurn(t *testing.T) {
	s := newSite(t, sessions.Options{})
	first, _ := s.said("first")
	path := s.path("/cancel")
	late := cancelBody(first.TurnID)
	s.done(first.CommandID, `{"nativeSessionId":"native"}`)
	s.report(ended(1, first.TurnID, "completed"))
	s.changesNothing(func() { testutil.RequireError(t, s.Send("POST", path, late), 409, protocol.ErrorCodeNoTurnInProgress) })

	second, _ := s.said("second")
	s.changesNothing(func() {
		// The first copy arrives after the user has started a different turn.
		key := testutil.WithKey("delayed")
		testutil.RequireError(t, s.Send("POST", path, late, key), 409, protocol.ErrorCodeNoTurnInProgress)
		testutil.RequireError(t, s.Send("POST", path, late, key), 409, protocol.ErrorCodeNoTurnInProgress)
		testutil.RequireError(t, s.Send("POST", path, late, func(r *http.Request) { r.ContentLength = -1 }), 409, protocol.ErrorCodeNoTurnInProgress)
	})
	require.Equal(t, second.TurnID, s.get().CurrentTurn.ID)
	res := testutil.Decode[protocol.CommandAccepted](t, s.Send("POST", path, cancelBody(second.TurnID)))
	assert.Equal(t, protocol.CancelParams{SessionID: s.session, TurnID: second.TurnID}, paramsOf[protocol.CancelParams](s, res.CommandID))
	assert.Len(t, s.machine.commands(protocol.CommandKindCancel), 1)
}

func TestCancelRequest_ReplayAfterTurnChangeDoesNotCancelAgain(t *testing.T) {
	s := newSite(t, sessions.Options{})
	first, _ := s.said("first")
	path, body, key := s.path("/cancel"), cancelBody(first.TurnID), testutil.WithKey("cancel")
	sent := testutil.Decode[protocol.CommandAccepted](t, s.Send("POST", path, body, key))
	assert.Equal(t, first.TurnID, paramsOf[protocol.CancelParams](s, sent.CommandID).TurnID)
	s.done(first.CommandID, `{"nativeSessionId":"native"}`)
	s.report(ended(1, first.TurnID, "cancelled"))
	second, _ := s.said("second")
	s.changesNothing(func() {
		got := testutil.Decode[protocol.CommandAccepted](t, s.Send("POST", path, body, key))
		assert.Equal(t, sent, got)
		testutil.RequireError(t, s.Send("POST", path, cancelBody(second.TurnID), key), 400, protocol.ErrorCodeInvalidRequest)
	})
	assert.Len(t, s.machine.commands(protocol.CommandKindCancel), 1)
}

func TestCancelRequest_OnlyAnEmptyBodyUsesTheOldBehavior(t *testing.T) {
	s := newSite(t, sessions.Options{})
	first, _ := s.said("first")
	path := s.path("/cancel")
	for _, body := range []string{" ", "null", "{}", `{"expectedTurnId":""}`, `{"expectedTurnId":null}`, `{"expectedTurnId":42}`, `{"expectedTurnId":"x","extra":"y"}`, cancelBody(first.TurnID + "\x00")} {
		s.changesNothing(func() {
			testutil.RequireError(t, s.Send("POST", path, body), 400, protocol.ErrorCodeInvalidRequest)
		})
	}
	legacy := testutil.Decode[protocol.CommandAccepted](t, s.Send("POST", path, "", func(r *http.Request) { r.ContentLength = -1 }))
	assert.Equal(t, first.TurnID, paramsOf[protocol.CancelParams](s, legacy.CommandID).TurnID)
	assert.Len(t, s.machine.commands(protocol.CommandKindCancel), 1)
}
