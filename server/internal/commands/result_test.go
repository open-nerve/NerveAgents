//go:build integration

package commands_test

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestResult_IsStoredFollowedUpAndConfirmed(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	id := s.createPrompt()
	assert.Contains(t, string(s.row(id).Params), text)
	s.pass(time.Second)
	s.result(ok(id, `{"nativeSessionId":"n1"}`))

	row := s.row(id)
	assert.Equal(t, "done", row.Status)
	assert.JSONEq(t, `{"nativeSessionId":"n1"}`, string(*row.Result))
	assert.Nil(t, row.Error)
	assert.True(t, s.clock().Equal(*row.FinishedAt))
	assert.NotContains(t, string(row.Params), text, "it is in the record of the message")
	assert.Contains(t, string(row.Params), `"turnId"`)

	assert.Equal(t, []string{id}, s.machine.acks())
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "done"}, s.statuses(id))
	require.Len(t, calls.all(), 1)
	assert.Equal(t, protocol.CommandStatusDone, calls.all()[0].Status)
	assert.JSONEq(t, `{"nativeSessionId":"n1"}`, string(calls.all()[0].Result))
	assert.Nil(t, calls.all()[0].Err)
	assert.Equal(t, row, calls.rows[0])
	assert.NotContains(t, s.log.String(), "n1")
}

// The machine keeps what is not confirmed, and reports it again.
func TestResult_NobodyKnowsWhetherItIsStored_IsNotConfirmed(t *testing.T) {
	for name, carriedOut := range map[string]bool{"it is": true, "it is not": false} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, commands.Options{})
			id := s.createPrompt()
			var line testutil.DatabaseLine
			s.store = store.New(line.Pool(t, s.pool, 2), s.recorder)
			s.store.SetEndTimeout(100 * time.Millisecond)
			s.commands = commands.New(s.store, s.machine, s.clock, commands.Options{})

			line.BreakAtCommit(carriedOut, true)
			result := ok(id, `{"nativeSessionId":"n1"}`)
			require.ErrorIs(t, s.commands.HandleResult(t.Context(), s.machine.id, result), store.ErrOutcomeUnknown)
			assert.Empty(t, s.machine.acks())
			line.Repair()
			s.result(result)
			assert.Equal(t, []string{id}, s.machine.acks())
			assert.Equal(t, protocol.CommandStatusDone, s.status(id))
		})
	}
}

func TestResult_FailureOfTheMachine_KeepsItsReason(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindSetOption)
	id := s.create(protocol.CommandKindSetOption, protocol.SetOptionParams{
		SessionID: s.session, Agent: "codex", Cwd: "/p", NativeSessionID: "n", Option: "model", Value: "m",
	})
	option := protocol.OptionID("model")
	m := failed(id, protocol.ErrorCodeOptionInvalid, "/secret/place says no")
	m.Error.Option = &option
	s.result(m)

	assert.Equal(t, protocol.CommandStatusFailed, s.status(id))
	require.Len(t, calls.all(), 1)
	assert.Equal(t, protocol.CommandStatusFailed, calls.all()[0].Status)
	assert.Equal(t, *m.Error, calls.all()[0].Err.Detail())
	pushes := s.pushes(id)
	assert.Equal(t, m.Error, pushes[len(pushes)-1].Error)
	assert.Contains(t, s.log.String(), "option_invalid")
	assert.NotContains(t, s.log.String(), "/secret/place")
}

func TestResult_IsCheckedByTheKindOfTheCommand(t *testing.T) {
	s := newSite(t, commands.Options{})
	const options = `{"options":{"model":null,"effort":null,"mode":null}}`
	for kind, tt := range map[protocol.CommandKind]struct {
		params         any
		valid, invalid []string // empty for none
	}{
		protocol.CommandKindCheckDir:    {checkDir, []string{resolved}, []string{`{"resolvedPath":""}`, options, ``}},
		protocol.CommandKindListOptions: {protocol.ListOptionsParams{Agent: "codex", Cwd: "/p"}, []string{options}, []string{`{"options":{}}`, ``}},
		protocol.CommandKindPrompt:      {s.prompt(), []string{`{"nativeSessionId":"n"}`}, []string{`{"nativeSessionId":7}`, ``}},
		protocol.CommandKindCancel:      {protocol.CancelParams{SessionID: s.session, TurnID: "t"}, []string{``, `{}`}, []string{resolved}},
		protocol.CommandKindAnswerApproval: {
			protocol.AnswerApprovalParams{SessionID: s.session, ApprovalID: "a", OptionID: "o"}, []string{``, `{}`}, []string{resolved},
		},
		protocol.CommandKindSetOption: {
			protocol.SetOptionParams{SessionID: s.session, Agent: "codex", Cwd: "/p", NativeSessionID: "n", Option: "model", Value: "m"},
			[]string{options}, []string{`{"options":null}`, ``},
		},
		protocol.CommandKindCloseSession: {protocol.CloseSessionParams{SessionID: s.session}, []string{``, `{}`}, []string{resolved}},
	} {
		calls := s.finishes(kind)
		for _, result := range tt.valid {
			id := s.create(kind, tt.params)
			s.result(ok(id, result))
			assert.Equal(t, protocol.CommandStatusDone, s.status(id), "%s: %s", kind, result)
			assert.Contains(t, s.machine.acks(), id)
		}
		for _, result := range tt.invalid {
			id := s.create(kind, tt.params)
			s.result(ok(id, result))
			row := s.row(id)
			assert.Equal(t, "failed", row.Status, "%s: %s", kind, result)
			assert.Nil(t, row.Result)
			var detail protocol.ErrorDetail
			require.NoError(t, json.Unmarshal(*row.Error, &detail))
			assert.Equal(t, protocol.ErrorCodeInternal, detail.Code)
			assert.Contains(t, s.machine.acks(), id, "the machine cannot do any better")
		}
		assert.Len(t, calls.all(), len(tt.valid)+len(tt.invalid), kind)
	}
	assert.NotContains(t, s.log.String(), "/secret/place")
}

// The machine can answer before the server has noted what has become of the command.
func TestResult_BeforeTheStatusIsNoted_StaysFinished(t *testing.T) {
	for name, connected := range map[string]bool{"sent": true, "connection broken": false} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, commands.Options{})
			answered := make(chan error, 1)
			s.machine.set(func() {
				s.machine.connected = connected
				s.machine.onCommand = func(c *protocol.Command) {
					go func() {
						answered <- s.commands.HandleResult(context.Background(), s.machine.id, ok(c.CommandID, resolved))
					}()
					s.waitForStatus(c.CommandID, protocol.CommandStatusDone)
				}
			})
			id := s.checkDir()
			require.NoError(t, testutil.Receive(t, "the result", answered))
			assert.Equal(t, protocol.CommandStatusDone, s.status(id))
			assert.Equal(t, []protocol.CommandStatus{"pending", "done"}, s.statuses(id))
		})
	}
}

// Between the change of a status and its push, the command can end.
func TestResult_WhileAnotherStatusIsBeingPushed_IsPushedLast(t *testing.T) {
	s := newSite(t, commands.Options{})
	answered := make(chan error, 1)
	s.recorder.before = func(c protocol.CommandState) {
		if c.Status == protocol.CommandStatusSent {
			go func() { answered <- s.commands.HandleResult(context.Background(), s.machine.id, ok(c.ID, resolved)) }()
			s.waitForStatus(c.ID, protocol.CommandStatusDone)
			testutil.MustWait(t, answered)
		}
	}
	id := s.checkDir()
	require.NoError(t, testutil.Receive(t, "the result", answered))
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "done"}, s.statuses(id))
}

func TestResult_Twice_IsFollowedUpOnceAndConfirmedTwice(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	id := s.createPrompt()
	s.result(ok(id, `{"nativeSessionId":"n1"}`))
	s.result(ok(id, `{"nativeSessionId":"n2"}`))
	s.result(failed(id, protocol.ErrorCodeInternal, ""))
	assert.Len(t, calls.all(), 1)
	assert.Equal(t, []string{id, id, id}, s.machine.acks())
	assert.JSONEq(t, `{"nativeSessionId":"n1"}`, string(*s.row(id).Result))
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "done"}, s.statuses(id))
}

func TestResult_SeveralAtOnce_IsFollowedUpOnce(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindCheckDir)
	id := s.checkDir()
	var all sync.WaitGroup
	for range 10 {
		all.Go(func() {
			assert.NoError(t, s.commands.HandleResult(t.Context(), s.machine.id, ok(id, resolved)))
		})
	}
	all.Wait()
	assert.Len(t, calls.all(), 1)
	assert.Len(t, s.machine.acks(), 10)
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "done"}, s.statuses(id))
}

func TestResult_CannotBeFollowedUp_IsNotConfirmedAndCanComeAgain(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := &finishes{err: assert.AnError}
	s.commands.OnFinished(protocol.CommandKindPrompt, func(ctx context.Context, tx *store.Tx, c dbgen.Command, o commands.Outcome) error {
		title := "changed"
		require.NoError(t, tx.SetSessionTitle(ctx, dbgen.SetSessionTitleParams{ID: *c.SessionID, Title: &title}))
		return calls.add(ctx, tx, c, o)
	})
	id := s.createPrompt()
	for _, notNow := range []error{assert.AnError, store.ErrNotFound} {
		calls.err = notNow
		require.ErrorIs(t, s.commands.HandleResult(t.Context(), s.machine.id, ok(id, `{"nativeSessionId":"n"}`)), notNow)
		row := s.row(id)
		assert.Equal(t, "sent", row.Status)
		assert.Contains(t, string(row.Params), text)
		assert.Zero(t, s.count(`session WHERE title = 'changed'`))
		assert.Empty(t, s.machine.acks())
	}

	calls.err = nil
	s.result(ok(id, `{"nativeSessionId":"n"}`))
	assert.Equal(t, protocol.CommandStatusDone, s.status(id))
	assert.Equal(t, 1, s.count(`session WHERE title = 'changed'`))
	assert.Equal(t, []string{id}, s.machine.acks())
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "done"}, s.statuses(id))
}

// If the content were taken for a broken database, the machine would be
// disconnected, and send the same again, for ever.
func TestResult_ContentThatTheDatabaseRefuses_FailsTheCommandOnly(t *testing.T) {
	s := newSite(t, commands.Options{})
	refused := &pgconn.PgError{Code: "23505", Message: text}
	first := s.checkDir()
	s.commands.OnFinished(protocol.CommandKindCheckDir, func(_ context.Context, _ *store.Tx, _ dbgen.Command, o commands.Outcome) error {
		if o.Status == protocol.CommandStatusDone {
			return refused
		}
		return nil
	})
	s.result(ok(first, resolved))
	assert.Equal(t, protocol.CommandStatusFailed, s.status(first))
	assert.Equal(t, protocol.ErrorCodeInternal, s.pushes(first)[2].Error.Code)
	assert.Equal(t, []string{first}, s.machine.acks())

	second := s.checkDir()
	s.commands.OnFinished(protocol.CommandKindCheckDir, func(context.Context, *store.Tx, dbgen.Command, commands.Outcome) error {
		return refused
	})
	s.result(ok(second, resolved))
	assert.Equal(t, protocol.CommandStatusSent, s.status(second))
	assert.Equal(t, []string{first}, s.machine.acks(), "nothing is stored, so nothing is confirmed")
	assert.NotContains(t, s.log.String(), text)
}

func TestResult_FromAnotherMachine_ChangesNothing(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindCheckDir)
	id := s.checkDir()
	s.machine.id = ids.New() // whoever is spoken to from now on
	s.addMachine(s.machine.id)
	s.result(ok(id, resolved))
	s.state(protocol.CommandsState{
		Seen: []protocol.SeenCommand{seen(ok(id, resolved))}, Running: []string{id}, Unseen: []string{id},
	})
	s.pass(time.Hour)
	s.state(protocol.CommandsState{Unseen: []string{id}})
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	assert.Empty(t, calls.all())
	assert.Equal(t, []string{id, id}, s.machine.acks(), "as for a command that does not exist")
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent"}, s.statuses(id))
}

func TestResult_OfNoCommand_IsOnlyConfirmed(t *testing.T) {
	s := newSite(t, commands.Options{})
	id := ids.New()
	s.result(ok(id, resolved))
	s.result(ok("no id", resolved))
	assert.Equal(t, []string{id, "no id"}, s.machine.acks())
	assert.Empty(t, s.recorder.Events())
}

func TestResult_SessionIsDeleted_IsOnlyConfirmed(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	id := s.createPrompt()

	// The deletion is under way when the result arrives.
	inside, proceed := make(chan struct{}), make(chan struct{})
	deleted := make(chan error, 1)
	go func() {
		deleted <- s.store.InSession(context.Background(), s.session, func(tx *store.Tx, _ dbgen.Session) error {
			close(inside)
			<-proceed
			_, err := tx.DeleteSession(context.Background(), s.session)
			return err
		})
	}()
	testutil.Receive(t, "the deletion begins", inside)
	handled := make(chan error, 1)
	go func() {
		handled <- s.commands.HandleResult(context.Background(), s.machine.id, ok(id, `{"nativeSessionId":"n"}`))
	}()
	testutil.MustWait(t, handled)
	close(proceed)
	require.NoError(t, testutil.Receive(t, "the deletion", deleted))
	require.NoError(t, testutil.Receive(t, "the result", handled))
	assert.Equal(t, []string{id}, s.machine.acks())
	assert.Empty(t, calls.all())
	assert.Zero(t, s.count("command"))
}

// Deleting a machine takes minutes, and has the rows of its sessions.
func TestResult_MachineIsBeingRemoved_DoesNotWait(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	id := s.createPrompt()
	s.execute(`UPDATE machine SET credential_hash = ''`)
	release := testutil.NewConsole(t, s.pool).Lock(`DELETE FROM machine`)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	assert.NoError(t, s.commands.HandleResult(ctx, s.machine.id, ok(id, `{"nativeSessionId":"n"}`)))
	assert.Empty(t, calls.all())
	release()
}

// What OnFinished writes to the session, and publishes, has its place among all
// other writes to it.
func TestResult_OfASession_WaitsForOtherWriters(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	id := s.createPrompt()
	handled := make(chan error, 1)
	require.NoError(t, s.store.InSession(t.Context(), s.session, func(*store.Tx, dbgen.Session) error {
		go func() {
			handled <- s.commands.HandleResult(context.Background(), s.machine.id, ok(id, `{"nativeSessionId":"n"}`))
		}()
		testutil.MustWait(t, handled)
		assert.Empty(t, calls.all())
		return nil
	}))
	require.NoError(t, testutil.Receive(t, "the result", handled))
	assert.Len(t, calls.all(), 1)
}

func TestResult_IsConfirmedWhenItIsStored(t *testing.T) {
	s := newSite(t, commands.Options{})
	id := s.checkDir()
	confirmed := false
	s.machine.set(func() {
		s.machine.onAck = func(string) {
			confirmed = true
			assert.Equal(t, protocol.CommandStatusDone, s.status(id))
		}
	})
	s.result(ok(id, resolved))
	assert.True(t, confirmed)
}

func TestResult_ConnectionEnds_WaitsNoLonger(t *testing.T) {
	s := newSite(t, commands.Options{})
	id := s.createPrompt()
	ctx, cancel := context.WithCancel(t.Context())
	require.NoError(t, s.store.InSession(t.Context(), s.session, func(*store.Tx, dbgen.Session) error {
		handled := make(chan error, 1)
		go func() { handled <- s.commands.HandleResult(ctx, s.machine.id, ok(id, `{"nativeSessionId":"n"}`)) }()
		testutil.MustWait(t, handled)
		cancel()
		assert.ErrorIs(t, testutil.Receive(t, "the result", handled), context.Canceled)
		return nil
	}))
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	assert.Empty(t, s.machine.acks())
}

func TestResult_ConnectionEndsWhileItIsStored_IsStored(t *testing.T) {
	for name, create := range map[string]func(s *site) string{
		"of a session": (*site).createPrompt,
		"of none":      func(s *site) string { return s.create(protocol.CommandKindPrompt, s.prompt()) },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, commands.Options{})
			connection, end := context.WithCancel(t.Context())
			s.commands.OnFinished(protocol.CommandKindPrompt, func(ctx context.Context, tx *store.Tx, _ dbgen.Command, _ commands.Outcome) error {
				end()
				_, err := tx.GetSession(ctx, s.session)
				return err
			})
			id := create(s)
			require.NoError(t, s.commands.HandleResult(connection, s.machine.id, ok(id, `{"nativeSessionId":"n"}`)))
			assert.Equal(t, protocol.CommandStatusDone, s.status(id))
			assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "done"}, s.statuses(id))
		})
	}
}

func TestResult_DatabaseDoesNotAnswer_IsGivenUpWithoutConfirmation(t *testing.T) {
	s := newSite(t, commands.Options{})
	id := s.checkDir()
	s.commands = commands.New(s.store, s.machine, s.clock, commands.Options{Timeout: 100 * time.Millisecond})
	hold, err := s.pool.Begin(t.Context())
	require.NoError(t, err)
	_, err = hold.Exec(t.Context(), `SELECT FROM command FOR UPDATE`)
	require.NoError(t, err)
	err = s.commands.HandleResult(t.Context(), s.machine.id, ok(id, resolved))
	require.True(t, errors.Is(err, context.DeadlineExceeded), "%v", err)
	assert.Empty(t, s.machine.acks())
	require.NoError(t, hold.Rollback(t.Context()))
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
}
