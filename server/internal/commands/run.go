package commands

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/stopping"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// Running is a command whose result somebody waits for.
type Running struct {
	service   *Service
	id        string
	machineID string
	sessionID *string
	woken     chan struct{} // holds an item when there is something new to look at
}

// Run creates a command, waits until it has ended, and returns its result, or why
// it failed, see Wait.
//
// It must not be called in a transaction, nor in an AfterCommit function.
func (s *Service) Run(ctx context.Context, machineID string, sessionID *string, kind protocol.CommandKind, params any) (json.RawMessage, error) {
	if sessionID != nil && !ids.Valid(*sessionID) {
		return nil, apierr.SessionNotFound()
	}
	var running *Running
	err := s.write(ctx, sessionID, func(ctx context.Context, tx *store.Tx) (err error) {
		running, err = s.Start(ctx, tx, machineID, sessionID, kind, params)
		return err
	})
	switch {
	case errors.Is(err, store.ErrMachineRemoved):
		return nil, apierr.MachineNotFound()
	case errors.Is(err, store.ErrNotFound):
		return nil, apierr.SessionNotFound()
	case err != nil:
		return nil, err
	}
	return running.Wait(ctx)
}

// Start is Create for a caller that wants the result, and that has more to do in
// the transaction, such as finding out the parameters. Once tx is committed, Wait
// has to be called; if it is rolled back, there is nothing to wait for. An error of
// Start has to roll it back.
func (s *Service) Start(ctx context.Context, tx *store.Tx, machineID string, sessionID *string, kind protocol.CommandKind, params any) (*Running, error) {
	r := &Running{service: s, machineID: machineID, sessionID: sessionID, woken: make(chan struct{}, 1)}
	// Before the command is sent, which Create has done after this: the result can
	// be fast.
	tx.AfterCommit(func() { s.expect(r) })
	var err error
	r.id, err = s.Create(ctx, tx, machineID, sessionID, kind, params)
	return r, err
}

// Wait waits until the command has ended, and returns its result, or why it failed.
// The error is command_result_unknown if the machine is not connected after the
// deadline of the command, if no result has come after RunLimit, or if the server
// stops; the command then goes on without Wait. Wait ends with ctx. It is to be called
// once, without any lock or transaction.
func (r *Running) Wait(ctx context.Context) (json.RawMessage, error) {
	defer r.service.forget(r)
	return r.service.wait(ctx, r)
}

func (s *Service) expect(r *Running) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.running[r.id] = r
}

func (s *Service) forget(r *Running) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.running, r.id)
}

// wake makes the Wait of the command, if there is one, look at it again.
func (s *Service) wake(commandID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r := s.running[commandID]; r != nil {
		r.wake()
	}
}

// MachineRemoved ends the calls of Wait and Run that wait for this machine, unless
// it is still there after all. It is for machines.OnRemoved.
func (s *Service) MachineRemoved(machineID string) {
	s.wakeAll(func(r *Running) bool { return r.machineID == machineID })
}

// SessionRemoved is MachineRemoved for a session.
func (s *Service) SessionRemoved(sessionID string) {
	s.wakeAll(func(r *Running) bool { return r.sessionID != nil && *r.sessionID == sessionID })
}

func (s *Service) wakeAll(concerned func(*Running) bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.running {
		if concerned(r) {
			r.wake()
		}
	}
}

func (r *Running) wake() {
	select {
	case r.woken <- struct{}{}:
	default: // it is going to look anyway
	}
}

func (s *Service) wait(ctx context.Context, r *Running) (json.RawMessage, error) {
	deadline, limit := s.after(s.options.Deadline), s.after(s.options.RunLimit)
	late := false
	for {
		var last bool
		select {
		case <-r.woken:
		case <-deadline:
			late = true
		case <-limit:
			last = true
		case <-ctx.Done():
			if !stopping.Now(ctx) {
				return nil, ctx.Err()
			}
			// One last look, which the stop must not cut off: the result may have come at
			// the last moment.
			last, ctx = true, context.WithoutCancel(ctx)
		}
		status, result, err := s.outcome(ctx, r)
		var known *apierr.Error
		switch {
		case status == protocol.CommandStatusDone, errors.As(err, &known):
			return result, err
		case err != nil && ctx.Err() == nil:
			logFault("cannot look at a command", r.machineID, r.id, err)
		}
		if last || late && status == protocol.CommandStatusUnknown {
			return nil, apierr.New(protocol.ErrorCodeCommandResultUnknown, "it is not known whether the machine has carried this out")
		}
	}
}

// outcome looks at the command of r. If it has failed or is gone, the error is an
// *apierr.Error; any other error says nothing about it.
func (s *Service) outcome(ctx context.Context, r *Running) (protocol.CommandStatus, json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	c, err := s.store.Read().GetCommand(ctx, r.id)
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
	if err := s.checkMachine(ctx, r.machineID); err != nil {
		return "", nil, err
	}
	if gone {
		return "", nil, apierr.SessionNotFound()
	}
	return protocol.CommandStatus(c.Status), nil, nil
}
