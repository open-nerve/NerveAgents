//go:build integration

package commands_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func requireCode(t *testing.T, err error, code protocol.ErrorCode) {
	t.Helper()
	var refused *apierr.Error
	require.ErrorAs(t, err, &refused)
	require.Equal(t, code, refused.Code)
}

func TestCreate_IsSentOnceItIsCommitted(t *testing.T) {
	s := newSite(t, commands.Options{})
	var id string
	require.NoError(t, s.store.Tx(t.Context(), func(tx *store.Tx) (err error) {
		id, err = s.commands.Create(t.Context(), tx, s.machine.id, &s.session, protocol.CommandKindPrompt, s.prompt())
		assert.Empty(t, s.machine.commands(), "before the commit")
		assert.Empty(t, s.pushes(id))
		return err
	}))
	assert.True(t, ids.Valid(id))

	sent := received[*protocol.Command](s.machine)
	require.Len(t, sent, 1)
	assert.Equal(t, id, sent[0].CommandID)
	assert.Equal(t, protocol.CommandKindPrompt, sent[0].Kind)
	want, err := json.Marshal(s.prompt())
	require.NoError(t, err)
	assert.JSONEq(t, string(want), string(sent[0].Params))

	row := s.row(id)
	assert.Equal(t, "sent", row.Status)
	assert.Equal(t, s.session, *row.SessionID)
	assert.True(t, s.now.Equal(row.CreatedAt))
	assert.True(t, s.now.Add(30*time.Second).Equal(row.DeadlineAt))
	assert.Nil(t, row.FinishedAt)
	assert.Equal(t, []protocol.CommandState{
		{ID: id, Kind: protocol.CommandKindPrompt, SessionID: &s.session, Status: protocol.CommandStatusPending},
		{ID: id, Kind: protocol.CommandKindPrompt, SessionID: &s.session, Status: protocol.CommandStatusSent},
	}, s.pushes(id))

	for _, expected := range []string{id, s.machine.id, "prompt", "pending", "sent"} {
		assert.Contains(t, s.log.String(), expected)
	}
	assert.NotContains(t, s.log.String(), text)
	assert.NotContains(t, s.log.String(), "/p")
}

func TestCreate_RolledBack_IsNeitherSentNorAnnounced(t *testing.T) {
	s := newSite(t, commands.Options{})
	err := s.store.Tx(t.Context(), func(tx *store.Tx) error {
		_, err := s.commands.Create(t.Context(), tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
		require.NoError(t, err)
		return assert.AnError
	})
	require.ErrorIs(t, err, assert.AnError)
	assert.Zero(t, s.count("command"))
	assert.Empty(t, s.machine.commands())
	assert.Empty(t, s.recorder.Events())
}

// refusal has a command created in a transaction that is committed whatever
// Create says, so that something it has written would stay.
func (s *site) refusal(machineID string, kind protocol.CommandKind, params any) (refused error) {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(s.t.Context(), timeout)
	defer cancel()
	require.NoError(s.t, s.store.Tx(ctx, func(tx *store.Tx) error {
		_, refused = s.commands.Create(ctx, tx, machineID, nil, kind, params)
		return nil
	}))
	require.Error(s.t, refused)
	assert.Zero(s.t, s.count("command"))
	assert.Empty(s.t, s.machine.commands())
	assert.Empty(s.t, s.recorder.Events())
	return refused
}

func TestCreate_MachineOffline_WritesNothing(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.disconnect()
	requireCode(t, s.refusal(s.machine.id, protocol.CommandKindCheckDir, checkDir), protocol.ErrorCodeMachineOffline)
}

func TestCreate_MachineRemovedOrUnknown_WritesNothingAndDoesNotWait(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.execute(`UPDATE machine SET credential_hash = ''`)
	deletion, err := s.pool.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = deletion.Rollback(context.Background()) }()
	_, err = deletion.Exec(t.Context(), `DELETE FROM machine`)
	require.NoError(t, err)

	for _, id := range []string{s.machine.id, ids.New(), "no id\x00"} {
		requireCode(t, s.refusal(id, protocol.CommandKindCheckDir, checkDir), protocol.ErrorCodeMachineNotFound)
	}
}

// The deletion of the machine takes its row first, then waits for the session. If the
// command waited for the machine in turn, neither would ever end.
func TestCreate_MachineIsDeletedMeanwhile_TheDeletionWaits(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.execute(`CREATE FUNCTION held() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(1); RETURN NEW; END $$`)
	s.execute(`CREATE TRIGGER held BEFORE INSERT ON command FOR EACH ROW EXECUTE FUNCTION held()`)
	hold, err := s.pool.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = hold.Rollback(context.Background()) }()
	_, err = hold.Exec(t.Context(), `SELECT pg_advisory_xact_lock(1)`)
	require.NoError(t, err)
	const waiting = `SELECT count(*) = $1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`

	created, deleted := make(chan error, 1), make(chan error, 1)
	go func() {
		created <- s.store.InSession(context.Background(), s.session, func(tx *store.Tx, _ dbgen.Session) error {
			_, err := s.commands.Create(context.Background(), tx, s.machine.id, &s.session, protocol.CommandKindPrompt, s.prompt())
			return err
		})
	}()
	s.waitFor(waiting, 1)
	go func() {
		_, err := s.pool.Exec(context.Background(), `DELETE FROM machine`)
		deleted <- err
	}()
	s.waitFor(waiting, 2)
	require.NoError(t, hold.Commit(t.Context()))
	assert.NoError(t, testutil.Receive(t, "the command", created))
	assert.NoError(t, testutil.Receive(t, "the deletion", deleted))
	assert.Zero(t, s.count("command"))
}

// The parameters come from this server, so it is no mistake of the user if they
// are wrong.
func TestCreate_ParamsThatNoMachineAccepts_AreAFaultOfTheServer(t *testing.T) {
	s := newSite(t, commands.Options{})
	long := s.prompt()
	long.Text = strings.Repeat("x", 4<<20)
	for name, tt := range map[string]struct {
		kind   protocol.CommandKind
		params any
	}{
		"another kind":  {protocol.CommandKindCheckDir, s.prompt()},
		"empty":         {protocol.CommandKindCheckDir, protocol.CheckDirParams{}},
		"unknown kind":  {"dance", checkDir},
		"too long":      {protocol.CommandKindPrompt, long},
		"not even JSON": {protocol.CommandKindCheckDir, func() {}},
	} {
		err := s.refusal(s.machine.id, tt.kind, tt.params)
		var forUser *apierr.Error
		assert.False(t, errors.As(err, &forUser), "%s: %v", name, err)
		assert.NotContains(t, err.Error(), text)
	}
}

// Escaped as JSON in HTML is, these would be six times as long.
func TestCreate_LongTextOfSpecialCharacters_IsSentAsItIs(t *testing.T) {
	s := newSite(t, commands.Options{})
	params := s.prompt()
	params.Text = strings.Repeat("<&>", 1<<20)
	s.create(protocol.CommandKindPrompt, params)
	sent := received[*protocol.Command](s.machine)
	require.Len(t, sent, 1)
	assert.Less(t, len(sent[0].Params), 4<<20)
}

func TestCreate_ConnectionEndsBeforeItIsSent_IsUnknownNotOffline(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.machine.set(func() { s.machine.connected = false }) // still online, as during Disconnected
	id := s.checkDir()
	assert.Equal(t, protocol.CommandStatusUnknown, s.status(id))
	assert.Equal(t, []protocol.CommandStatus{"pending", "unknown"}, s.statuses(id))
	assert.Empty(t, s.machine.commands())
}

func TestCreate_ContextOfTheCallerIsOver_IsStillSentAndNoted(t *testing.T) {
	s := newSite(t, commands.Options{})
	ctx, cancel := context.WithCancel(t.Context())
	var id string
	require.NoError(t, s.store.Tx(t.Context(), func(tx *store.Tx) (err error) {
		id, err = s.commands.Create(ctx, tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
		cancel()
		return err
	}))
	assert.Equal(t, []string{id}, s.machine.commands())
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
}

func TestCreate_GatewayRefusesItForGood_Fails(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	s.machine.set(func() { s.machine.refuses = errors.New("too long") })
	id := s.createPrompt()

	row := s.row(id)
	assert.Equal(t, "failed", row.Status)
	assert.NotNil(t, row.FinishedAt)
	require.Len(t, calls.all(), 1)
	assert.Equal(t, protocol.CommandStatusFailed, calls.all()[0].Status)
	assert.Equal(t, protocol.ErrorCodeInternal, calls.all()[0].Err.Code)
	assert.Equal(t, []protocol.CommandStatus{"pending", "failed"}, s.statuses(id))
}

// It is in the queue of the machine already, which is what counts. The status is put
// right when the server starts again.
func TestCreate_TheServerStopsWhileTheStatusIsNoted_ReturnsAtOnce(t *testing.T) {
	s := newSite(t, commands.Options{Timeout: never})
	console := testutil.NewConsole(t, s.pool)
	var release func()
	s.machine.set(func() {
		s.machine.onCommand = func(*protocol.Command) { release = console.Lock(`LOCK TABLE command IN SHARE MODE`) }
	})
	ctx, stop := testutil.Stoppable(t)
	created := make(chan error, 1)
	go func() {
		created <- s.store.Tx(ctx, func(tx *store.Tx) error {
			_, err := s.commands.Create(ctx, tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
			return err
		})
	}()
	console.WaitForBlocked(1)
	testutil.MustWait(t, created)
	stop()
	require.NoError(t, testutil.Receive(t, "the end", created))
	release()
	assert.Equal(t, 1, console.Number(`SELECT count(*) FROM command WHERE status = 'pending'`))
}
