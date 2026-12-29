//go:build integration

package commands_test

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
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

type answer struct {
	result json.RawMessage
	err    error
}

// run calls Run, and returns once the command has been handed to the machine, or
// refused by it.
func (s *site) run(ctx context.Context, sessionID *string, kind protocol.CommandKind, params any) (id string, answered <-chan answer) {
	s.t.Helper()
	taken, answers := make(chan string, 1), make(chan answer, 1)
	s.machine.set(func() {
		s.machine.onCommand = func(c *protocol.Command) {
			select {
			case taken <- c.CommandID:
			default: // sent again
			}
		}
	})
	go func() {
		result, err := s.commands.Run(ctx, s.machine.id, sessionID, kind, params)
		answers <- answer{result, err}
	}()
	return testutil.Receive(s.t, "the command", taken), answers
}

func (s *site) runCheckDir() (id string, answered <-chan answer) {
	s.t.Helper()
	return s.run(s.t.Context(), nil, protocol.CommandKindCheckDir, checkDir)
}

func TestRun_ReturnsTheResultOnceItIsConfirmed(t *testing.T) {
	s := newSite(t, patient)
	id, answered := s.runCheckDir()
	s.machine.set(func() {
		s.machine.onAck = func(string) { testutil.MustWait(t, answered) }
	})
	s.result(ok(id, resolved))
	got := testutil.Receive(t, "the answer", answered)
	require.NoError(t, got.err)
	assert.JSONEq(t, resolved, string(got.result))
}

func TestRun_OfASession_ReturnsTheResult(t *testing.T) {
	s := newSite(t, patient)
	id, answered := s.run(t.Context(), &s.session, protocol.CommandKindCancel, protocol.CancelParams{SessionID: s.session, TurnID: "t"})
	assert.Equal(t, s.session, *s.row(id).SessionID)
	s.result(ok(id, ""))
	got := testutil.Receive(t, "the answer", answered)
	require.NoError(t, got.err)
	assert.Empty(t, got.result)
}

// The machine can be faster than the rest of Create. Whether it really is, is up to
// chance here; TestRun_CannotBeSentAtAll_ReturnsInternal is about an outcome that
// always comes before Create has returned.
func TestRun_ResultComesBeforeCreateHasReturned_IsNotMissed(t *testing.T) {
	s := newSite(t, patient)
	var handling sync.WaitGroup
	s.machine.set(func() {
		s.machine.onCommand = func(c *protocol.Command) {
			handling.Go(func() {
				assert.NoError(t, s.commands.HandleResult(context.Background(), s.machine.id, ok(c.CommandID, resolved)))
			})
			s.waitForStatus(c.CommandID, protocol.CommandStatusDone)
		}
	})
	for range 50 {
		answered := make(chan answer, 1)
		go func() {
			result, err := s.commands.Run(context.Background(), s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
			answered <- answer{result, err}
		}()
		got := testutil.Receive(t, "the answer", answered)
		require.NoError(t, got.err)
		assert.JSONEq(t, resolved, string(got.result))
	}
	handling.Wait()
}

func TestRun_MachineReportsAnError_ReturnsIt(t *testing.T) {
	s := newSite(t, patient)
	id, answered := s.runCheckDir()
	s.result(failed(id, protocol.ErrorCodeDirNotFound, "no such directory"))
	assert.Equal(t, apierr.New(protocol.ErrorCodeDirNotFound, "no such directory"), testutil.Receive(t, "the answer", answered).err)
}

func TestRun_Undelivered_ReturnsThat(t *testing.T) {
	s := newSite(t, patient)
	id, answered := s.runCheckDir()
	s.reconnect()
	s.pass(never)
	s.state(protocol.CommandsState{Unseen: []string{id}})
	requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeCommandUndelivered)
}

func TestRun_CannotBeSentAtAll_ReturnsInternal(t *testing.T) {
	s := newSite(t, patient)
	s.machine.set(func() { s.machine.refuses = errors.New("too long") })
	_, answered := s.runCheckDir()
	requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeInternal)
}

func TestRun_NothingCanBeCreated_ReturnsWhy(t *testing.T) {
	s := newSite(t, patient)
	run := func(machineID string, sessionID *string) error {
		_, err := s.commands.Run(t.Context(), machineID, sessionID, protocol.CommandKindCheckDir, checkDir)
		return err
	}
	gone, noID := ids.New(), "no id\x00"
	requireCode(t, run(gone, nil), protocol.ErrorCodeMachineNotFound)
	requireCode(t, run(s.machine.id, &gone), protocol.ErrorCodeSessionNotFound)
	requireCode(t, run(s.machine.id, &noID), protocol.ErrorCodeSessionNotFound)
	s.disconnect()
	requireCode(t, run(s.machine.id, nil), protocol.ErrorCodeMachineOffline)
	assert.Zero(t, s.count("command"))
}

// The limits of Run, by default.
const (
	deadline = 30 * time.Second
	runLimit = 75 * time.Second
)

func TestRun_DisconnectedAtTheDeadline_IsUnknown(t *testing.T) {
	s := newSite(t, commands.Options{})
	alarms := s.alarms()
	id, answered := s.runCheckDir()
	s.disconnect()
	testutil.MustWait(t, answered) // the machine could still come back
	alarms.ring(deadline)
	requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, protocol.CommandStatusUnknown, s.status(id), "its result may still come")
}

func TestRun_DisconnectedAfterTheDeadline_IsUnknownAtOnce(t *testing.T) {
	s := newSite(t, commands.Options{})
	alarms := s.alarms()
	_, answered := s.runCheckDir()
	alarms.ring(deadline)
	testutil.MustWait(t, answered) // the machine is connected
	s.disconnect()
	requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeCommandResultUnknown)
}

func TestRun_ReconnectedInTime_GoesOnWaiting(t *testing.T) {
	for name, answer := range map[string]func(id string) protocol.CommandsState{
		"running": func(id string) protocol.CommandsState { return protocol.CommandsState{Running: []string{id}} },
		"unseen":  func(id string) protocol.CommandsState { return protocol.CommandsState{Unseen: []string{id}} },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, commands.Options{})
			alarms := s.alarms()
			id, answered := s.runCheckDir()
			s.reconnect()
			s.state(answer(id))
			require.Equal(t, protocol.CommandStatusSent, s.status(id))
			alarms.ring(deadline)
			testutil.MustWait(t, answered)
			s.result(ok(id, resolved))
			assert.NoError(t, testutil.Receive(t, "the answer", answered).err)
		})
	}
}

func TestRun_NoAnswerAtAll_IsUnknownInTheEnd(t *testing.T) {
	s := newSite(t, commands.Options{})
	alarms := s.alarms()
	id, answered := s.runCheckDir()
	alarms.ring(deadline)
	testutil.MustWait(t, answered)
	alarms.ring(runLimit)
	requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	s.result(ok(id, resolved)) // for nobody
	assert.Equal(t, protocol.CommandStatusDone, s.status(id))
}

// In the other tests time does not pass by itself.
func TestRun_NothingHappens_EndsByItself(t *testing.T) {
	s := newSite(t, commands.Options{RunLimit: time.Millisecond})
	_, answered := s.runCheckDir()
	requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeCommandResultUnknown)
}

func TestRun_CallerGivesUp_ReturnsAtOnce(t *testing.T) {
	s := newSite(t, patient)
	ctx, cancel := context.WithCancel(t.Context())
	id, answered := s.run(ctx, nil, protocol.CommandKindCheckDir, checkDir)
	cancel()
	assert.ErrorIs(t, testutil.Receive(t, "the answer", answered).err, context.Canceled)
	s.result(ok(id, resolved))
	assert.Equal(t, protocol.CommandStatusDone, s.status(id))
}

// The command goes on: the machine may carry it out.
func TestRun_TheServerStops_IsUnknownAtOnce(t *testing.T) {
	s := newSite(t, patient)
	ctx, stop := testutil.Stoppable(t)
	id, answered := s.run(ctx, nil, protocol.CommandKindCheckDir, checkDir)
	s.waitForStatus(id, protocol.CommandStatusSent)
	testutil.MustWait(t, answered)
	stop()
	requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	assert.Zero(t, s.commands.Waiting())
}

// Whoever waits may just be looking at the command when the server stops.
func TestRun_TheResultIsThereWhenTheServerStops_ReturnsIt(t *testing.T) {
	s := newSite(t, patient)
	ctx, stop := testutil.Stoppable(t)
	id, answered := s.run(ctx, nil, protocol.CommandKindCheckDir, checkDir)
	s.waitForStatus(id, protocol.CommandStatusSent)
	s.execute(`UPDATE command SET status = 'done', result = $2, finished_at = now() WHERE id = $1`, id, resolved)
	stop()
	got := testutil.Receive(t, "the answer", answered)
	require.NoError(t, got.err)
	assert.JSONEq(t, resolved, string(got.result))
}

func TestRun_MachineIsRemoved_ReturnsAtOnce(t *testing.T) {
	for name, remove := range map[string]string{
		"its data is still there": `UPDATE machine SET credential_hash = '' WHERE id = $1`,
		"all of it is gone":       `DELETE FROM machine WHERE id = $1`,
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, patient)
			_, answered := s.runCheckDir()
			s.commands.MachineRemoved(s.machine.id) // but its removal has failed
			s.commands.MachineRemoved(ids.New())
			testutil.MustWait(t, answered)
			s.execute(remove, s.machine.id)
			s.commands.MachineRemoved(s.machine.id)
			requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeMachineNotFound)
		})
	}
}

func TestRun_ForASessionOfAMachineThatIsBeingRemoved(t *testing.T) {
	s := newSite(t, patient)
	s.execute(`UPDATE machine SET credential_hash = ''`)
	_, err := s.commands.Run(t.Context(), s.machine.id, &s.session, protocol.CommandKindCancel, protocol.CancelParams{SessionID: s.session, TurnID: "t"})
	requireCode(t, err, protocol.ErrorCodeMachineNotFound)
}

func TestRun_SessionIsDeleted_ReturnsThat(t *testing.T) {
	cancel := func(s *site) (id string, answered <-chan answer) {
		return s.run(s.t.Context(), &s.session, protocol.CommandKindCancel, protocol.CancelParams{SessionID: s.session, TurnID: "t"})
	}
	remove := func(s *site) {
		require.NoError(t, s.store.InSession(t.Context(), s.session, func(tx *store.Tx, _ dbgen.Session) error {
			_, err := tx.DeleteSession(t.Context(), s.session)
			return err
		}))
	}
	t.Run("when the result comes", func(t *testing.T) {
		s := newSite(t, patient)
		id, answered := cancel(s)
		remove(s)
		s.result(ok(id, ""))
		requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeSessionNotFound)
		assert.Equal(t, []string{id}, s.machine.acks())
	})
	t.Run("at the deadline", func(t *testing.T) {
		s := newSite(t, commands.Options{})
		alarms := s.alarms()
		_, answered := cancel(s)
		remove(s)
		alarms.ring(deadline)
		requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeSessionNotFound)
	})
}

// Its data is still being deleted then.
func TestRun_SessionIsRemoved_ReturnsThatAtOnce(t *testing.T) {
	s := newSite(t, patient)
	_, answered := s.run(t.Context(), &s.session, protocol.CommandKindCancel, protocol.CancelParams{SessionID: s.session, TurnID: "t"})
	s.commands.SessionRemoved(s.session) // but that is not true
	testutil.MustWait(t, answered)
	s.execute(`UPDATE session SET removed_at = now()`)
	s.commands.SessionRemoved(ids.New())
	testutil.MustWait(t, answered)
	s.commands.SessionRemoved(s.session)
	requireCode(t, testutil.Receive(t, "the answer", answered).err, protocol.ErrorCodeSessionNotFound)
}

func TestStart_TheResultComesBeforeAnybodyWaits_IsNotMissed(t *testing.T) {
	s := newSite(t, patient)
	var running *commands.Running
	require.NoError(t, s.store.Tx(t.Context(), func(tx *store.Tx) (err error) {
		running, err = s.commands.Start(t.Context(), tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
		return err
	}))
	s.result(ok(s.machine.commands()[0], resolved))
	result, err := running.Wait(t.Context())
	require.NoError(t, err)
	assert.JSONEq(t, resolved, string(result))
	assert.Zero(t, s.commands.Waiting())
}

func TestStart_RolledBack_LeavesNothingBehind(t *testing.T) {
	s := newSite(t, patient)
	require.ErrorIs(t, s.store.Tx(t.Context(), func(tx *store.Tx) error {
		_, err := s.commands.Start(t.Context(), tx, s.machine.id, nil, protocol.CommandKindCheckDir, checkDir)
		require.NoError(t, err)
		return assert.AnError
	}), assert.AnError)
	assert.Empty(t, s.machine.commands())
	assert.Zero(t, s.commands.Waiting())
}
