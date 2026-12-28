package commands

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// waiter is a call of Run that waits for its command.
type waiter struct {
	commandID, machineID string
	woken                chan struct{} // holds an item when there is something new to look at
}

// Run creates a command, waits until it has ended, and returns its result, or why
// it failed. The error is command_result_unknown if the machine is not connected
// after the deadline of the command, or no result has come after RunLimit; the
// command then goes on without Run. Run ends with ctx.
//
// It must not be called in a transaction, nor in an AfterCommit function.
func (s *Service) Run(ctx context.Context, machineID string, sessionID *string, kind protocol.CommandKind, params any) (json.RawMessage, error) {
	sessionNotFound := apierr.New(protocol.ErrorCodeSessionNotFound, "session not found")
	if sessionID != nil && !ids.Valid(*sessionID) {
		return nil, sessionNotFound
	}
	var w *waiter
	defer func() { s.forget(w) }()
	err := s.write(ctx, sessionID, func(ctx context.Context, tx *store.Tx) error {
		id, err := s.Create(ctx, tx, machineID, sessionID, kind, params)
		if err != nil {
			return err
		}
		w = s.expect(id, machineID) // before the command is sent, as the result can be fast
		return nil
	})
	if errors.Is(err, store.ErrNotFound) {
		return nil, sessionNotFound
	}
	if err != nil {
		return nil, err
	}
	return s.wait(ctx, w)
}

func (s *Service) expect(commandID, machineID string) *waiter {
	w := &waiter{commandID: commandID, machineID: machineID, woken: make(chan struct{}, 1)}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.waiters[commandID] = w
	return w
}

func (s *Service) forget(w *waiter) {
	if w != nil {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.waiters, w.commandID)
	}
}

// wake makes the Run of the command, if there is one, look at it again.
func (s *Service) wake(commandID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if w := s.waiters[commandID]; w != nil {
		w.wake()
	}
}

func (w *waiter) wake() {
	select {
	case w.woken <- struct{}{}:
	default: // it is going to look anyway
	}
}

// MachineRemoved ends the calls of Run that wait for this machine, unless it is
// still there after all. It is for machines.OnRemoved.
func (s *Service) MachineRemoved(machineID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, w := range s.waiters {
		if w.machineID == machineID {
			w.wake()
		}
	}
}

func (s *Service) wait(ctx context.Context, w *waiter) (json.RawMessage, error) {
	deadline, limit := time.NewTimer(s.options.Deadline), time.NewTimer(s.options.RunLimit)
	defer deadline.Stop()
	defer limit.Stop()
	late := false
	for {
		var last bool
		select {
		case <-w.woken:
		case <-deadline.C:
			late = true
		case <-limit.C:
			last = true
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		status, result, err := s.outcome(ctx, w)
		var known *apierr.Error
		switch {
		case status == protocol.CommandStatusDone, errors.As(err, &known):
			return result, err
		case err != nil && ctx.Err() == nil:
			logFault("cannot look at a command", w.machineID, w.commandID, err)
		}
		if last || late && status == protocol.CommandStatusUnknown {
			return nil, apierr.New(protocol.ErrorCodeCommandResultUnknown, "it is not known whether the machine has carried this out")
		}
	}
}

// outcome looks at the command of w. If it has failed or is gone, the error is an
// *apierr.Error; any other error says nothing about it.
func (s *Service) outcome(ctx context.Context, w *waiter) (protocol.CommandStatus, json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	c, err := s.store.Read().GetCommand(ctx, w.commandID)
	gone := errors.Is(err, pgx.ErrNoRows)
	if err != nil && !gone {
		return "", nil, err
	}
	if failed := errorOf(c); failed != nil {
		return protocol.CommandStatus(c.Status), nil, failed
	}
	if c.FinishedAt != nil {
		if c.Result == nil {
			return protocol.CommandStatusDone, nil, nil
		}
		return protocol.CommandStatusDone, *c.Result, nil
	}
	if err := s.checkMachine(ctx, s.store.Read(), w.machineID); err != nil {
		return "", nil, err
	}
	if gone {
		return "", nil, apierr.New(protocol.ErrorCodeSessionNotFound, "session not found")
	}
	return protocol.CommandStatus(c.Status), nil, nil
}
