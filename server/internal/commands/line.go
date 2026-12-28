package commands

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// line is what the service remembers about the connection to a machine. It stays
// for as long as the server runs, as there are only as many as there are machines.
//
// Its lock is held from sending a command until its status is changed and pushed,
// and for every other change to a status that is not final. A final status is
// stored without it, in the transaction of the session, but pushed under it. So
// the others are pushed before, or find that the command has ended and push
// nothing: the last push is the last status.
type line struct {
	sync.Mutex
	// The commands that were sent, or that the machine has confirmed, since it was
	// last asked about the open ones. It cannot have meant these if it answers that
	// it has not seen them.
	arriving map[string]struct{}
	// How often the open commands have been looked through, at the beginning and at
	// the end of a connection.
	looks atomic.Int64
}

func (s *Service) line(machineID string) *line {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := s.lines[machineID]
	if found == nil {
		found = &line{arriving: map[string]struct{}{}}
		s.lines[machineID] = found
	}
	return found
}

// arrives reports whether the command is on its way to the machine, or there.
func (l *line) arrives(id string) bool {
	l.Lock()
	defer l.Unlock()
	_, found := l.arriving[id]
	return found
}

// send puts a command that is committed in the queue of its machine. looks is from
// before the command could be seen by others. send is for AfterCommit functions,
// so the session of the command is locked.
func (s *Service) send(ctx context.Context, c dbgen.Command, looks int64) {
	err := s.trySend(ctx, c, looks)
	if err == nil {
		return
	}
	// No machine will ever take it. As the session is still locked, a transaction of
	// its own has the same rights as one of InSession, which must not be called here.
	logFault("a command cannot be sent", c.MachineID, c.ID, err)
	ctx, cancel := s.limited(ctx)
	defer cancel()
	err = s.store.Tx(ctx, func(tx *store.Tx) error {
		return s.finish(ctx, tx, c, failure("the server could not send this to the machine"))
	})
	if err != nil {
		logFault("a command that cannot be sent cannot be finished either", c.MachineID, c.ID, err)
	}
	s.wake(c.ID)
}

// trySend returns an error if no machine will ever accept the command.
func (s *Service) trySend(ctx context.Context, c dbgen.Command, looks int64) error {
	line := s.line(c.MachineID)
	line.Lock()
	defer line.Unlock()
	ctx, cancel := s.limited(ctx)
	defer cancel()
	if line.looks.Load() != looks {
		// The open commands have been looked through since. If this one was among
		// them, it is settled with the machine, or has already been.
		current, err := s.store.Read().GetCommand(ctx, c.ID)
		if err != nil {
			logFault("a command is not sent, as its status cannot be read", c.MachineID, c.ID, err)
			return nil
		}
		if current.Status != string(protocol.CommandStatusPending) {
			return nil
		}
	}
	if c.Status == string(protocol.CommandStatusPending) {
		s.tell(c) // only here, as it must not come after another status
	}

	err := s.sender.Send(c.MachineID, messageOf(c))
	switch {
	case err == nil:
		line.arriving[c.ID] = struct{}{}
		err = s.markSent(ctx, c.MachineID, c.ID)
	case errors.Is(err, edgegw.ErrOffline):
		err = s.markUnknown(ctx, c.MachineID, c.ID)
	default:
		return err
	}
	if err != nil {
		// The result does not depend on the status, nor does settling it later.
		logFault("the status of a command is out of date", c.MachineID, c.ID, err)
	}
	return nil
}

// markSent and markUnknown change the status of those commands that are still
// open. The line has to be locked.
func (s *Service) markSent(ctx context.Context, machineID string, commandIDs ...string) error {
	changed, err := s.store.Read().MarkCommandsSent(ctx, dbgen.MarkCommandsSentParams{IDs: commandIDs, MachineID: machineID})
	if err != nil {
		return fmt.Errorf("note that commands are sent: %w", err)
	}
	for _, c := range changed {
		s.tell(c)
	}
	return nil
}

func (s *Service) markUnknown(ctx context.Context, machineID string, commandIDs ...string) error {
	changed, err := s.store.Read().MarkCommandsUnknown(ctx, dbgen.MarkCommandsUnknownParams{IDs: commandIDs, MachineID: machineID})
	if err != nil {
		return fmt.Errorf("note that the results of commands are unknown: %w", err)
	}
	for _, c := range changed {
		s.tell(c)
		s.wake(c.ID)
	}
	return nil
}

// tellEnd pushes that a command has ended. It is for AfterCommit functions.
func (s *Service) tellEnd(c dbgen.Command) {
	line := s.line(c.MachineID)
	line.Lock()
	defer line.Unlock()
	delete(line.arriving, c.ID)
	s.tell(c)
}

// tell pushes the command to all pages, and logs it. The line has to be locked.
func (s *Service) tell(c dbgen.Command) {
	state := protocol.CommandState{
		ID: c.ID, Kind: protocol.CommandKind(c.Kind), SessionID: c.SessionID, Status: protocol.CommandStatus(c.Status),
	}
	about := []any{"command", c.ID, "machine", c.MachineID, "kind", c.Kind, "status", c.Status}
	if failed := errorOf(c); failed != nil {
		detail := failed.Detail()
		state.Error = &detail
		about = append(about, "code", detail.Code)
	}
	slog.Info("a command has changed", about...)
	s.store.Publish(push.Event{Message: protocol.CommandPush{Type: protocol.CommandPushTypeCommand, Command: state}})
}

// logFault logs an error, without the content that it may quote.
func logFault(what, machineID, commandID string, err error) {
	slog.Error(what, "command", commandID, "machine", machineID, "error", logsafe.Error(err))
}
