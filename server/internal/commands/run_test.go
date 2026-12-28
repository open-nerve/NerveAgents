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
	return receive(s.t, "the command", taken), answers
}

func (s *site) runCheckDir() (id string, answered <-chan answer) {
	s.t.Helper()
	return s.run(s.t.Context(), nil, protocol.CommandKindCheckDir, checkDir)
}

func TestRun_ReturnsTheResultOnceItIsConfirmed(t *testing.T) {
	s := newSite(t, patient)
	id, answered := s.runCheckDir()
	s.machine.set(func() {
		s.machine.onAck = func(string) { mustWait(t, answered) }
	})
	s.result(ok(id, resolved))
	got := receive(t, "the answer", answered)
	require.NoError(t, got.err)
	assert.JSONEq(t, resolved, string(got.result))
}

func TestRun_OfASession_ReturnsTheResult(t *testing.T) {
	s := newSite(t, patient)
	id, answered := s.run(t.Context(), &s.session, protocol.CommandKindCancel, protocol.CancelParams{SessionID: s.session, TurnID: "t"})
	assert.Equal(t, s.session, *s.row(id).SessionID)
	s.result(ok(id, ""))
	got := receive(t, "the answer", answered)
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
		got := receive(t, "the answer", answered)
		require.NoError(t, got.err)
		assert.JSONEq(t, resolved, string(got.result))
	}
	handling.Wait()
}

func TestRun_MachineReportsAnError_ReturnsIt(t *testing.T) {
	s := newSite(t, patient)
	id, answered := s.runCheckDir()
	s.result(failed(id, protocol.ErrorCodeDirNotFound, "no such directory"))
	assert.Equal(t, apierr.New(protocol.ErrorCodeDirNotFound, "no such directory"), receive(t, "the answer", answered).err)
}

func TestRun_Undelivered_ReturnsThat(t *testing.T) {
	s := newSite(t, patient)
	id, answered := s.runCheckDir()
	s.reconnect()
	s.pass(never)
	s.state(protocol.CommandsState{Unseen: []string{id}})
	requireCode(t, receive(t, "the answer", answered).err, protocol.ErrorCodeCommandUndelivered)
}

func TestRun_CannotBeSentAtAll_ReturnsInternal(t *testing.T) {
	s := newSite(t, patient)
	s.machine.set(func() { s.machine.refuses = errors.New("too long") })
	_, answered := s.runCheckDir()
	requireCode(t, receive(t, "the answer", answered).err, protocol.ErrorCodeInternal)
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

func TestRun_DisconnectedAtTheDeadline_IsUnknown(t *testing.T) {
	s := newSite(t, commands.Options{Deadline: time.Second, RunLimit: never})
	id, answered := s.runCheckDir()
	s.disconnect()
	mustWait(t, answered) // the machine could still come back
	requireCode(t, receive(t, "the answer", answered).err, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, protocol.CommandStatusUnknown, s.status(id), "its result may still come")
}

func TestRun_DisconnectedAfterTheDeadline_IsUnknownAtOnce(t *testing.T) {
	const deadline = 50 * time.Millisecond
	s := newSite(t, commands.Options{Deadline: deadline, RunLimit: never})
	_, answered := s.runCheckDir()
	time.Sleep(2 * deadline) // passes, and must not matter, while the machine is connected
	mustWait(t, answered)
	s.disconnect()
	requireCode(t, receive(t, "the answer", answered).err, protocol.ErrorCodeCommandResultUnknown)
}

func TestRun_ReconnectedInTime_GoesOnWaiting(t *testing.T) {
	for name, answer := range map[string]func(id string) protocol.CommandsState{
		"running": func(id string) protocol.CommandsState { return protocol.CommandsState{Running: []string{id}} },
		"unseen":  func(id string) protocol.CommandsState { return protocol.CommandsState{Unseen: []string{id}} },
	} {
		t.Run(name, func(t *testing.T) {
			const deadline = time.Second
			s := newSite(t, commands.Options{Deadline: deadline, RunLimit: never})
			id, answered := s.runCheckDir()
			s.reconnect()
			s.state(answer(id))
			require.Equal(t, protocol.CommandStatusSent, s.status(id))
			time.Sleep(deadline) // passes, and must not matter any more
			mustWait(t, answered)
			s.result(ok(id, resolved))
			assert.NoError(t, receive(t, "the answer", answered).err)
		})
	}
}

func TestRun_NoAnswerAtAll_IsUnknownInTheEnd(t *testing.T) {
	s := newSite(t, commands.Options{Deadline: 10 * time.Millisecond, RunLimit: 300 * time.Millisecond})
	id, answered := s.runCheckDir()
	mustWait(t, answered)
	requireCode(t, receive(t, "the answer", answered).err, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, protocol.CommandStatusSent, s.status(id))
	s.result(ok(id, resolved)) // for nobody
	assert.Equal(t, protocol.CommandStatusDone, s.status(id))
}

func TestRun_CallerGivesUp_ReturnsAtOnce(t *testing.T) {
	s := newSite(t, patient)
	ctx, cancel := context.WithCancel(t.Context())
	id, answered := s.run(ctx, nil, protocol.CommandKindCheckDir, checkDir)
	cancel()
	assert.ErrorIs(t, receive(t, "the answer", answered).err, context.Canceled)
	s.result(ok(id, resolved))
	assert.Equal(t, protocol.CommandStatusDone, s.status(id))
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
			mustWait(t, answered)
			s.execute(remove, s.machine.id)
			s.commands.MachineRemoved(s.machine.id)
			requireCode(t, receive(t, "the answer", answered).err, protocol.ErrorCodeMachineNotFound)
		})
	}
}

func TestRun_SessionIsDeleted_ReturnsThat(t *testing.T) {
	cancel := func(s *site) (id string, answered <-chan answer) {
		return s.run(s.t.Context(), &s.session, protocol.CommandKindCancel, protocol.CancelParams{SessionID: s.session, TurnID: "t"})
	}
	remove := func(s *site) {
		require.NoError(t, s.store.InSession(t.Context(), s.session, func(tx *store.Tx, _ dbgen.Session) error {
			return tx.DeleteSession(t.Context(), s.session)
		}))
	}
	t.Run("when the result comes", func(t *testing.T) {
		s := newSite(t, patient)
		id, answered := cancel(s)
		remove(s)
		s.result(ok(id, ""))
		requireCode(t, receive(t, "the answer", answered).err, protocol.ErrorCodeSessionNotFound)
		assert.Equal(t, []string{id}, s.machine.acks())
	})
	t.Run("at the deadline", func(t *testing.T) {
		s := newSite(t, commands.Options{Deadline: 300 * time.Millisecond, RunLimit: never})
		_, answered := cancel(s)
		remove(s)
		requireCode(t, receive(t, "the answer", answered).err, protocol.ErrorCodeSessionNotFound)
	})
}
