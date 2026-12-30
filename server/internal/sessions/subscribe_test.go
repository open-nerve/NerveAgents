//go:build integration

package sessions_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestSubscribe_AnswersWithTheSessionAsItIs(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.startTurn()
	defer s.sessions.CloseProject(s.machine.id)() // its sessions are still there until each is removed
	answers := 0
	require.NoError(t, s.sessions.Subscribe(t.Context(), s.session, func(snapshot push.Subscription) {
		view, machineID := snapshot.Session, snapshot.MachineID
		assert.NotEmpty(t, snapshot.Epoch)
		assert.Equal(t, protocol.Revision("0"), snapshot.Revision)
		answers++
		expected, err := s.sessions.Get(t.Context(), s.session)
		assert.NoError(t, err)
		assert.Equal(t, expected, view)
		assert.NotNil(t, view.CurrentTurn)
		assert.Equal(t, s.machine.id, machineID)
	}))
	assert.Equal(t, 1, answers)
}

// Otherwise the answer could be older than something that was pushed before it.
func TestSubscribe_NobodyWritesToTheSessionWhileItIsAnswered(t *testing.T) {
	s := newSite(t, sessions.Options{})
	written := make(chan error, 1)
	require.NoError(t, s.sessions.Subscribe(t.Context(), s.session, func(push.Subscription) {
		go func() {
			written <- s.byUser(func(ctx context.Context, c *sessions.Change) error { return c.SetTitle(ctx, "a secret title") })
		}()
		testutil.MustWait(t, written)
	}))
	require.NoError(t, testutil.Receive(t, "the write", written))
}

// The pages learn that a machine is gone, but not of each of its sessions. One that
// is subscribed to must be known by then.
func TestSubscribe_TheMachineIsNotDeletedWhileItIsAnswered(t *testing.T) {
	s := newSite(t, sessions.Options{})
	deleted := make(chan struct{})
	require.NoError(t, s.sessions.Subscribe(t.Context(), s.session, func(push.Subscription) {
		go func() {
			defer close(deleted)
			_, err := s.pool.Exec(context.Background(), `DELETE FROM machine WHERE id = $1`, s.machine.id)
			assert.NoError(t, err)
		}()
		s.WaitForBlocked(1)
	}))
	testutil.Receive(t, "the deletion", deleted)
}

func TestSubscribe_NoSuchSession(t *testing.T) {
	s := newSite(t, sessions.Options{})
	none := func(push.Subscription) { t.Error("there is nothing to answer") }
	for _, id := range []string{"", "secret\x00", ids.New()} {
		requireCode(t, protocol.ErrorCodeSessionNotFound, s.sessions.Subscribe(t.Context(), id, none))
	}
	removed := s.addSession(s.machine.id)
	require.NoError(t, s.sessions.Remove(t.Context(), removed))
	requireCode(t, protocol.ErrorCodeSessionNotFound, s.sessions.Subscribe(t.Context(), removed, none))

	// Deleting the machine can take minutes, for which nobody waits.
	s.Execute(`UPDATE machine SET credential_hash = ''`)
	release := s.Lock(`DELETE FROM machine WHERE id = $1`, s.machine.id)
	requireCode(t, protocol.ErrorCodeSessionNotFound, s.sessions.Subscribe(t.Context(), s.session, none))
	release()
}

func TestSubscribe_ItCannotBeFoundOut_IsAnotherError(t *testing.T) {
	s := newSite(t, sessions.Options{Timeout: 50 * time.Millisecond})
	none := func(push.Subscription) { t.Error("nobody knows the answer") }
	fails := func() {
		t.Helper()
		err := s.sessions.Subscribe(t.Context(), s.session, none)
		require.Error(t, err)
		var refused *apierr.Error
		require.False(t, errors.As(err, &refused), "%v", err)
	}
	// Somebody else has the session, in this server or beside it.
	require.NoError(t, s.sessions.WriteForUser(t.Context(), s.session, func(context.Context, *sessions.Change, dbgen.Session) error {
		fails()
		return nil
	}))
	release := s.Lock(`SELECT FROM session WHERE id = $1 FOR UPDATE`, s.session)
	fails()
	release()
}

// The snapshot is taken in the same critical section as the publication
// that can supersede it. An update queued while the page joins must follow
// the subscription, even if it only changes a row already on an old page.
func TestSubscribe_HistoryRegistrationFence(t *testing.T) {
	s := newSite(t, sessions.Options{})
	id := s.tracking()
	s.report(tool(2, id, "key", "running"))
	before := len(s.recorder.Events())
	done := make(chan error, 1)
	var epoch protocol.ToolIdentifier
	require.NoError(t, s.sessions.Subscribe(t.Context(), s.session, func(snapshot push.Subscription) {
		epoch = snapshot.Epoch
		assert.Equal(t, protocol.Revision("2"), snapshot.Revision)
		go func() {
			_, err := s.records(s.machine.id, s.session, update(3, id, "key", "succeeded"))
			done <- err
		}()
		testutil.MustWait(t, done)
		assert.Len(t, s.recorder.Events(), before)
	}))
	require.NoError(t, testutil.Receive(t, "update", done))
	after := s.recorder.Events()[before:]
	require.Len(t, after, 1)
	assert.Equal(t, protocol.TimelineChangedPush{Type: "timeline_changed", View: 2, SessionID: s.session, Revision: "3", Epoch: epoch}, after[0].Message)
	before++
	_, err := s.records(s.machine.id, s.session, tool(4, id, "second", "running"), update(5, id, "missing", "failed"))
	require.Error(t, err)
	assert.Len(t, s.recorder.Events(), before)
	require.NoError(t, s.sessions.Subscribe(t.Context(), s.session, func(snapshot push.Subscription) {
		assert.Equal(t, epoch, snapshot.Epoch)
		assert.Equal(t, protocol.Revision("3"), snapshot.Revision)
	}))
}
