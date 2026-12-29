//go:build integration

package commands_test

import (
	"context"
	"math/rand/v2"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestDisconnected_OpenCommandsBecomeUnknown(t *testing.T) {
	s := newSite(t, commands.Options{})
	first, second, done := s.checkDir(), s.createPrompt(), s.checkDir()
	s.result(ok(done, resolved))
	elsewhere := ids.New()
	s.addMachine(elsewhere)
	s.execute(`INSERT INTO command (id, machine_id, kind, params, status, created_at, deadline_at)
		VALUES ('elsewhere', $1, 'check_dir', '{}', 'sent', now(), now())`, elsewhere)

	s.disconnect()
	for _, id := range []string{first, second} {
		assert.Equal(t, protocol.CommandStatusUnknown, s.status(id))
		assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "unknown"}, s.statuses(id))
	}
	assert.Equal(t, protocol.CommandStatusDone, s.status(done))
	assert.Equal(t, protocol.CommandStatusSent, s.status("elsewhere"))
	assert.Contains(t, s.log.String(), `"status":"unknown"`)
}

// The rows of a machine that is being deleted are locked for as long as that takes.
func TestDisconnected_CommandsAreBeingDeleted_DoesNotWait(t *testing.T) {
	s := newSite(t, commands.Options{Timeout: never})
	s.checkDir()
	deletion, err := s.pool.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = deletion.Rollback(context.Background()) }()
	_, err = deletion.Exec(t.Context(), `DELETE FROM machine`)
	require.NoError(t, err)
	over := make(chan struct{})
	go func() { defer close(over); s.disconnect() }()
	testutil.Receive(t, "Disconnected", over)
}

func TestConnected_AsksForAllOpenCommands_TheOldestFirst(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.connect()
	assert.Equal(t, []string{}, s.machine.asked(), "asked all the same")

	first, done := s.checkDir(), s.checkDir()
	s.pass(time.Second)
	second := s.createPrompt()
	s.pass(-time.Hour) // the clock was wrong
	before := s.checkDir()
	s.result(ok(done, resolved))
	s.reconnect()
	assert.Equal(t, []string{before, first, second}, s.machine.asked())
}

func TestConnected_ConnectionIsGone_ReturnsTheError(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.machine.set(func() { s.machine.connected = false })
	assert.ErrorIs(t, s.commands.Connected(t.Context(), s.machine.id), edgegw.ErrOffline)
}

// The protocol limits a list to 10,000 items. A machine that has collected more
// could never connect again.
func TestConnected_VeryManyOpenCommands_AsksForTheOldestAndLogsIt(t *testing.T) {
	const most = 1000
	s := newSite(t, commands.Options{})
	add := func(from, to int) {
		s.execute(`INSERT INTO command (id, machine_id, kind, params, status, created_at, deadline_at)
			SELECT 'c' || n, $1, 'check_dir', '{}', 'unknown', $2::timestamptz + n * interval '1 second', $2
			FROM generate_series($3::int, $4::int) n`, s.machine.id, s.now, from, to)
	}
	add(1, most)
	s.connect()
	assert.Len(t, s.machine.asked(), most)
	assert.NotContains(t, s.log.String(), `"level":"WARN"`)

	add(most+1, 10001)
	s.connect()
	require.Len(t, s.machine.asked(), most)
	assert.Equal(t, "c1", s.machine.asked()[0])
	assert.Equal(t, "c1000", s.machine.asked()[most-1])
	assert.Regexp(t, `"level":"WARN",.*"machine":"`+s.machine.id+`","open":10001,"asked":1000}`, s.log.String())
}

func TestState_Seen_IsHandledAsAResult(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindCheckDir)
	good, bad, wrong := s.checkDir(), s.checkDir(), s.checkDir()
	s.reconnect()
	s.pass(time.Hour) // the deadline is for commands that have not arrived
	s.state(protocol.CommandsState{Seen: []protocol.SeenCommand{
		seen(ok(good, resolved)), seen(failed(bad, protocol.ErrorCodeDirNotFound, "")), seen(ok(wrong, `{}`)),
	}})
	assert.Equal(t, protocol.CommandStatusDone, s.status(good))
	assert.Equal(t, protocol.CommandStatusFailed, s.status(bad))
	assert.Equal(t, protocol.CommandStatusFailed, s.status(wrong))
	assert.Equal(t, []string{good, bad, wrong}, s.machine.acks())
	assert.Len(t, calls.all(), 3)
	assert.Equal(t, protocol.ErrorCodeDirNotFound, calls.all()[1].Err.Code)
}

func TestState_Running_IsWaitedForAndNotSentAgain(t *testing.T) {
	s := newSite(t, commands.Options{})
	id, lost := s.checkDir(), s.checkDir()
	s.reconnect()
	s.pass(time.Hour)
	s.state(protocol.CommandsState{Running: []string{id, ids.New(), "no id\x00"}})
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	assert.Equal(t, protocol.CommandStatusUnknown, s.status(lost), "the machine has not said anything about it")
	s.state(protocol.CommandsState{Running: []string{id}, Unseen: []string{lost}})
	assert.Equal(t, protocol.CommandStatusUndelivered, s.status(lost))
	assert.Equal(t, []string{id, lost}, s.machine.commands())
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "unknown", "sent"}, s.statuses(id))
	s.result(ok(id, resolved))
	assert.Equal(t, protocol.CommandStatusDone, s.status(id))
}

func TestState_UnseenInTime_IsSentAgainWithTheSameID(t *testing.T) {
	s := newSite(t, commands.Options{})
	asked := []string{}
	s.commands.BeforeResend(protocol.CommandKindPrompt, func(_ context.Context, _ *store.Tx, c *dbgen.Command) (bool, error) {
		asked = append(asked, c.ID)
		assert.Contains(t, string(c.Params), text)
		return true, nil
	})
	id := s.createPrompt()
	s.reconnect()
	s.pass(30*time.Second - time.Millisecond)
	s.state(protocol.CommandsState{Unseen: []string{id, id}})
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	sent := received[*protocol.Command](s.machine)
	require.Len(t, sent, 2)
	assert.Equal(t, id, sent[1].CommandID)
	assert.JSONEq(t, string(sent[0].Params), string(sent[1].Params))
	assert.Equal(t, []string{id}, asked)
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "unknown", "sent"}, s.statuses(id))
}

// A prompt must not come after the command that cancels it.
func TestState_SeveralUnseen_AreSentAgainInTheOrderOfTheirCreation(t *testing.T) {
	s := newSite(t, commands.Options{})
	first, second, third := s.checkDir(), s.createPrompt(), s.checkDir()
	s.reconnect()
	s.state(protocol.CommandsState{Unseen: []string{third, first, second}})
	assert.Equal(t, []string{first, second, third}, s.machine.commands()[3:])
}

// Otherwise the user could end the turn in between, and it would run again.
func TestState_IsSentAgainBeforeAnybodyElseWritesToTheSession(t *testing.T) {
	s := newSite(t, commands.Options{})
	id := s.createPrompt()
	s.reconnect()
	s.machine.set(func() {
		s.machine.onCommand = func(*protocol.Command) {
			ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer cancel()
			err := s.store.InSession(ctx, s.session, func(*store.Tx, dbgen.Session) error { return nil })
			assert.ErrorIs(t, err, context.DeadlineExceeded)
		}
	})
	s.state(protocol.CommandsState{Unseen: []string{id}})
	assert.Equal(t, []string{id, id}, s.machine.commands())
}

func assertUndelivered(t *testing.T, s *site, id string, calls *finishes) {
	t.Helper()
	require.Equal(t, protocol.CommandStatusUndelivered, s.status(id))
	assert.Equal(t, []string{id}, s.machine.commands(), "not sent again")
	pushes := s.pushes(id)
	last := pushes[len(pushes)-1]
	assert.Equal(t, protocol.CommandStatusUndelivered, last.Status)
	assert.Equal(t, protocol.ErrorCodeCommandUndelivered, last.Error.Code)
	require.Len(t, calls.all(), 1)
	assert.Equal(t, protocol.CommandStatusUndelivered, calls.all()[0].Status)
	assert.Equal(t, protocol.ErrorCodeCommandUndelivered, calls.all()[0].Err.Code)
	assert.NotContains(t, string(s.row(id).Params), text)
	assert.Empty(t, s.machine.acks(), "the machine knows nothing of it")
}

func TestState_UnseenAfterTheDeadline_IsUndelivered(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	s.commands.BeforeResend(protocol.CommandKindPrompt, func(context.Context, *store.Tx, *dbgen.Command) (bool, error) {
		t.Error("asked in vain")
		return true, nil
	})
	id := s.createPrompt()
	s.reconnect()
	s.pass(30 * time.Second)
	s.state(protocol.CommandsState{Unseen: []string{id}})
	assertUndelivered(t, s, id, calls)
}

func TestState_NotWantedAnyMore_IsUndelivered(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	s.commands.BeforeResend(protocol.CommandKindPrompt, func(context.Context, *store.Tx, *dbgen.Command) (bool, error) {
		return false, nil
	})
	id := s.createPrompt()
	s.reconnect()
	s.state(protocol.CommandsState{Unseen: []string{id}})
	assertUndelivered(t, s, id, calls)
}

func TestState_CannotBeDecided_StaysUnknown(t *testing.T) {
	s := newSite(t, commands.Options{})
	broken := assert.AnError
	s.commands.BeforeResend(protocol.CommandKindPrompt, func(context.Context, *store.Tx, *dbgen.Command) (bool, error) {
		return false, broken
	})
	id := s.createPrompt()
	s.reconnect()
	require.ErrorIs(t, s.commands.HandleState(t.Context(), s.machine.id, state(protocol.CommandsState{Unseen: []string{id}})), broken)
	assert.Equal(t, protocol.CommandStatusUnknown, s.status(id))

	// By a content error the connection is not lost.
	broken = &pgconn.PgError{Code: "22000", Message: text}
	s.state(protocol.CommandsState{Unseen: []string{id}})
	assert.Equal(t, protocol.CommandStatusUnknown, s.status(id))
	assert.Equal(t, []string{id}, s.machine.commands())
	assert.NotContains(t, s.log.String(), text)
}

// The machine answers what it knew when it was asked. A command that is on its
// way since then will arrive, so neither may it be called undelivered, nor does
// it have to be sent again.
func TestState_UnseenButInTheQueue_IsLeftAlone(t *testing.T) {
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindPrompt)
	s.commands.BeforeResend(protocol.CommandKindPrompt, func(context.Context, *store.Tx, *dbgen.Command) (bool, error) {
		return false, nil
	})
	s.reconnect()
	id := s.createPrompt()
	for range 2 {
		s.state(protocol.CommandsState{Unseen: []string{id}})
		assert.Equal(t, protocol.CommandStatusSent, s.status(id))
		s.pass(time.Hour)
	}
	assert.Equal(t, []string{id}, s.machine.commands())
	assert.Empty(t, calls.all())

	// On the next connection it is no longer on its way.
	s.reconnect()
	s.state(protocol.CommandsState{Unseen: []string{id}})
	assertUndelivered(t, s, id, calls)
}

// connectBriefly lets the gateway take a command for a connection that ends before
// its turn. Then neither Connected nor Disconnected is called for that connection.
func (s *site) connectBriefly(create func() string) (id string) {
	s.t.Helper()
	s.disconnect()
	s.machine.set(func() { s.machine.connected, s.machine.online = true, true })
	id = create()
	require.Equal(s.t, protocol.CommandStatusSent, s.status(id))
	s.machine.set(func() { s.machine.connected, s.machine.online = false, false })
	return id
}

func TestState_UnseenAfterAConnectionThatNeverBegan_IsSettled(t *testing.T) {
	t.Run("in time", func(t *testing.T) {
		s := newSite(t, commands.Options{})
		id := s.connectBriefly(s.createPrompt)
		s.connect()
		assert.Equal(t, []string{id}, s.machine.asked())
		s.state(protocol.CommandsState{Unseen: []string{id}})
		assert.Equal(t, []string{id, id}, s.machine.commands(), "sent again")
		assert.Equal(t, protocol.CommandStatusSent, s.status(id))

		// Now it is on its way.
		s.pass(time.Hour)
		s.state(protocol.CommandsState{Unseen: []string{id}})
		assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	})
	t.Run("after the deadline", func(t *testing.T) {
		s := newSite(t, commands.Options{})
		calls := s.finishes(protocol.CommandKindPrompt)
		id := s.connectBriefly(s.createPrompt)
		s.pass(30 * time.Second)
		s.connect()
		s.state(protocol.CommandsState{Unseen: []string{id}})
		assertUndelivered(t, s, id, calls)
	})
}

// The machine contradicts itself, so it is not certain that the command was not
// carried out.
func TestState_RunningAndUnseenAtOnce_IsNotCalledUndelivered(t *testing.T) {
	for name, create := range map[string]func(s *site) string{
		"sent on the last connection": func(s *site) string {
			id := s.checkDir()
			s.reconnect()
			return id
		},
		"sent on this one, before the question": func(s *site) string {
			s.disconnect()
			s.machine.set(func() { s.machine.connected, s.machine.online = true, true })
			id := s.checkDir()
			s.connect()
			return id
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, commands.Options{})
			id := create(s)
			s.pass(time.Hour)
			s.state(protocol.CommandsState{Running: []string{id}, Unseen: []string{id}})
			s.state(protocol.CommandsState{Unseen: []string{id}})
			assert.Equal(t, protocol.CommandStatusSent, s.status(id))
			assert.Equal(t, []string{id}, s.machine.commands())
		})
	}
}

// createLater commits a command whose creator is held up before it can send it.
func (s *site) createLater() (id string, proceed func()) {
	s.t.Helper()
	committed, held, over := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		over <- s.store.InSession(context.Background(), s.session, func(tx *store.Tx, _ dbgen.Session) (err error) {
			tx.AfterCommit(func() { close(committed); <-held })
			id, err = s.commands.Create(context.Background(), tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
			return err
		})
	}()
	testutil.Receive(s.t, "the commit", committed)
	return id, func() {
		s.t.Helper()
		close(held)
		require.NoError(s.t, testutil.Receive(s.t, "the creator", over))
	}
}

func TestState_CreatorIsLate_DoesNotSendWhatIsUndelivered(t *testing.T) {
	for name, connections := range map[string]int{"same connection": 0, "the one after": 1} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, commands.Options{})
			id, proceed := s.createLater()
			s.reconnect()
			assert.Equal(t, []string{id}, s.machine.asked())
			s.pass(time.Hour)
			s.state(protocol.CommandsState{Unseen: []string{id}})
			for range connections {
				s.reconnect()
			}
			proceed()
			assert.Empty(t, s.machine.commands(), "it could be executed")
			assert.Equal(t, protocol.CommandStatusUndelivered, s.status(id))
			statuses := s.statuses(id)
			assert.Equal(t, protocol.CommandStatusUndelivered, statuses[len(statuses)-1])
		})
	}
}

// Whether the command is undelivered is not decided yet when the creator goes on.
func TestState_CreatorGoesOnWhileItIsDecided_DoesNotSend(t *testing.T) {
	s := newSite(t, commands.Options{})
	id, proceed := s.createLater()
	s.commands.BeforeResend(protocol.CommandKindCheckDir, func(context.Context, *store.Tx, *dbgen.Command) (bool, error) {
		proceed()
		return false, nil
	})
	s.reconnect()
	s.state(protocol.CommandsState{Unseen: []string{id}})
	assert.Empty(t, s.machine.commands())
	assert.Equal(t, protocol.CommandStatusUndelivered, s.status(id))
}

func TestState_CreatorIsLate_DoesNotSendTwice(t *testing.T) {
	s := newSite(t, commands.Options{})
	id, proceed := s.createLater()
	s.reconnect()
	s.state(protocol.CommandsState{Unseen: []string{id}})
	proceed()
	assert.Equal(t, []string{id}, s.machine.commands())
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	assert.Equal(t, []protocol.CommandStatus{"unknown", "sent"}, s.statuses(id))
}

// Nobody has asked the machine about such a command, so it is up to its creator.
func TestCreate_CommittedAfterTheMachineWasAsked_IsSentByItsCreator(t *testing.T) {
	s := newSite(t, commands.Options{})
	var id string
	require.NoError(t, s.store.Tx(t.Context(), func(tx *store.Tx) (err error) {
		id, err = s.commands.Create(t.Context(), tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
		s.reconnect()
		return err
	}))
	assert.Empty(t, s.machine.asked())
	assert.Equal(t, []string{id}, s.machine.commands())
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent"}, s.statuses(id))
}

// useOneConnection starts the server again, with a single connection to the
// database. What the test itself does has others.
func (s *site) useOneConnection() {
	s.t.Helper()
	cfg := s.pool.Config()
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(s.t.Context(), cfg)
	require.NoError(s.t, err)
	s.t.Cleanup(pool.Close)
	s.store = store.New(pool, s.recorder)
	s.commands = commands.New(s.store, s.machine, s.clock, commands.Options{})
}

// Connected has begun, but has not read the open commands when this one is stored.
// Now the machine is asked about it, so its creator must not send it any more.
func TestConnected_CommandIsStoredBeforeTheOpenOnesAreRead_IsSettledWithTheMachine(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.useOneConnection()
	connected := make(chan error, 1)
	var id string
	require.NoError(t, s.store.Tx(t.Context(), func(tx *store.Tx) (err error) {
		go func() { connected <- s.commands.Connected(context.Background(), s.machine.id) }()
		testutil.MustWait(t, connected) // for the connection that this transaction has
		id, err = s.commands.Create(t.Context(), tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
		return err
	}))
	require.NoError(t, testutil.Receive(t, "Connected", connected))
	assert.Equal(t, []string{id}, s.machine.asked())
	assert.Empty(t, s.machine.commands())
	assert.Equal(t, protocol.CommandStatusUnknown, s.status(id))
}

// holdSending keeps whoever sends the next command from going on until proceed.
func (s *site) holdSending() (held <-chan struct{}, proceed func()) {
	taken, going := make(chan struct{}), make(chan struct{})
	var once sync.Once
	s.machine.set(func() {
		s.machine.onCommand = func(*protocol.Command) {
			once.Do(func() { close(taken); <-going })
		}
	})
	return taken, func() { close(going) }
}

func TestDisconnected_WhileACommandIsBeingSent_ItEndsAsUnknown(t *testing.T) {
	s := newSite(t, commands.Options{})
	held, proceed := s.holdSending()
	created := make(chan string, 1)
	go func() { created <- s.checkDir() }()
	testutil.Receive(t, "the command", held)
	over := make(chan struct{})
	go func() { defer close(over); s.disconnect() }()
	testutil.MustWait(t, over)
	proceed()
	id := testutil.Receive(t, "Create", created)
	testutil.Receive(t, "Disconnected", over)
	assert.Equal(t, protocol.CommandStatusUnknown, s.status(id))
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent", "unknown"}, s.statuses(id))
}

// The creator has found the old connection broken, and notes that so late that
// the command has already been sent again on the new one.
func TestCreate_NotesLateThatTheOldConnectionWasBroken_StaysSent(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.machine.set(func() { s.machine.connected = false })
	held, proceed := s.holdSending()
	created := make(chan string, 1)
	go func() { created <- s.checkDir() }()
	testutil.Receive(t, "the command", held)
	reconciled := make(chan struct{})
	go func() {
		defer close(reconciled)
		s.reconnect()
		s.state(protocol.CommandsState{Unseen: s.machine.asked()})
	}()
	testutil.MustWait(t, reconciled)
	proceed()
	id := testutil.Receive(t, "Create", created)
	testutil.Receive(t, "the reconciliation", reconciled)
	assert.Equal(t, []string{id}, s.machine.commands())
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	assert.Equal(t, []protocol.CommandStatus{"pending", "unknown", "sent"}, s.statuses(id))
}

// The queue of the new connection may take a command before Connected is called.
func TestConnected_CommandWasSentBefore_StaysSent(t *testing.T) {
	s := newSite(t, commands.Options{})
	s.disconnect()
	s.machine.set(func() { s.machine.connected, s.machine.online = true, true })
	id := s.checkDir()
	s.connect()
	assert.Equal(t, []string{id}, s.machine.asked())
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	assert.Equal(t, []protocol.CommandStatus{"pending", "sent"}, s.statuses(id))
}

func TestRecover_WhatWasOpenBecomesUnknown(t *testing.T) {
	s := newSite(t, commands.Options{})
	sent, pending, done, asked := s.checkDir(), s.checkDir(), s.checkDir(), s.checkDir()
	s.execute(`UPDATE command SET status = 'pending' WHERE id = $1`, pending)
	s.result(ok(done, resolved))
	s.commands = commands.New(s.store, s.machine, s.clock, commands.Options{}) // the server starts again
	require.NoError(t, s.commands.Recover(t.Context()))
	for _, id := range []string{sent, pending, asked} {
		assert.Equal(t, protocol.CommandStatusUnknown, s.status(id))
		statuses := s.statuses(id)
		assert.Equal(t, protocol.CommandStatusUnknown, statuses[len(statuses)-1])
	}
	assert.Equal(t, protocol.CommandStatusDone, s.status(done))

	s.connect()
	s.state(protocol.CommandsState{Unseen: []string{sent}, Running: []string{pending}, Seen: []protocol.SeenCommand{seen(ok(asked, resolved))}})
	assert.Equal(t, protocol.CommandStatusSent, s.status(sent))
	assert.Equal(t, protocol.CommandStatusSent, s.status(pending))
	assert.Equal(t, protocol.CommandStatusDone, s.status(asked))
}

// Commands are created while the connection breaks again and again and the
// machine answers at any moment. In the end every command is finished, it is called
// undelivered if and only if the machine has never got it, and the last that the
// pages have heard of it is true.
func TestCommands_CreatedWhileTheConnectionBreaks(t *testing.T) {
	const creators, each, breaks = 8, 25, 40
	s := newSite(t, commands.Options{})
	calls := s.finishes(protocol.CommandKindCheckDir)
	done := map[string]bool{} // by the machine
	read := 0                 // how much of what was sent the machine has read
	// round lets the machine read what has arrived and answer it.
	round := func(random *rand.Rand) {
		s.machine.mu.Lock()
		arrived := s.machine.sent[read:]
		read = len(s.machine.sent)
		s.machine.mu.Unlock()
		for _, m := range arrived {
			switch m := m.(type) {
			case *protocol.Command:
				done[m.CommandID] = true
				if random.IntN(3) > 0 { // or the result is lost
					s.result(ok(m.CommandID, resolved))
				}
			case *protocol.CommandsPending:
				answer := protocol.CommandsState{}
				for _, id := range m.CommandIDs {
					if done[id] {
						answer.Seen = append(answer.Seen, seen(ok(id, resolved)))
					} else {
						answer.Unseen = append(answer.Unseen, id)
					}
				}
				s.state(answer)
			}
		}
	}

	var creating sync.WaitGroup
	for range creators {
		creating.Go(func() {
			for range each {
				err := s.store.Tx(context.Background(), func(tx *store.Tx) error {
					_, err := s.commands.Create(context.Background(), tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
					return err
				})
				if err != nil {
					assert.EqualError(t, err, string(protocol.ErrorCodeMachineOffline))
				}
			}
		})
	}
	seed := rand.Uint64()
	random := rand.New(rand.NewPCG(seed, 0))
	for range breaks {
		round(random)
		s.machine.set(func() { s.machine.connected = false })
		if random.IntN(2) == 0 { // what is still on its way is lost
			s.machine.set(func() { read = len(s.machine.sent) })
		}
		require.NoError(t, s.commands.Disconnected(t.Context(), s.machine.id))
		if random.IntN(3) == 0 { // a connection that ends before its turn
			s.machine.set(func() { s.machine.connected = true })
			s.checkDir()
			lost := random.IntN(2) == 0
			s.machine.set(func() {
				s.machine.connected = false
				if lost {
					read = len(s.machine.sent)
				}
			})
		}
		if random.IntN(4) == 0 {
			s.pass(time.Minute)
		}
		s.connect()
	}
	creating.Wait()
	round(random)
	s.reconnect()
	for range 5 { // the answers, the commands that are sent again, and results that are lost
		round(random)
		round(random)
		s.reconnect()
	}
	require.Zero(t, s.count(`command WHERE finished_at IS NULL`), "seed %d", seed)

	rows, err := s.pool.Query(t.Context(), `SELECT id, status FROM command`)
	require.NoError(t, err)
	statuses := map[string]protocol.CommandStatus{}
	for rows.Next() {
		var id, status string
		require.NoError(t, rows.Scan(&id, &status))
		statuses[id] = protocol.CommandStatus(status)
	}
	require.NoError(t, rows.Err())
	assert.NotEmpty(t, statuses)
	assert.Len(t, calls.all(), len(statuses), "each is followed up once; seed %d", seed)
	for id, status := range statuses {
		want := protocol.CommandStatusUndelivered
		if done[id] {
			want = protocol.CommandStatusDone
		}
		assert.Equal(t, want, status, "seed %d", seed)
		pushes := s.statuses(id)
		assert.Equal(t, status, pushes[len(pushes)-1], "%v; seed %d", pushes, seed)
	}
}

// Whoever holds a connection to the database must not wait for somebody who needs
// one.
func TestCommands_OneConnectionToTheDatabase_IsEnough(t *testing.T) {
	const creators, each = 10, 5
	s := newSite(t, commands.Options{})
	s.useOneConnection()
	taken := make(chan string, creators*each)
	s.machine.set(func() { s.machine.onCommand = func(c *protocol.Command) { taken <- c.CommandID } })

	var all sync.WaitGroup
	for i := range creators {
		all.Go(func() {
			for range each {
				var err error
				if i%2 == 0 {
					_, err = s.commands.Run(t.Context(), s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
				} else {
					_, err = s.commands.Run(t.Context(), s.machine.id, &s.session, protocol.CommandKindCheckDir, checkDir)
				}
				assert.NoError(t, err)
			}
		})
	}
	started := time.Now()
	for range creators * each {
		s.result(ok(testutil.Receive(t, "a command", taken), resolved))
	}
	all.Wait()
	assert.Less(t, time.Since(started), timeout/2)
	assert.Equal(t, creators*each, s.count(`command WHERE status = 'done'`))
}
