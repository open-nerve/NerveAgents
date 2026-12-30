package commands

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// maxPending is how many commands a machine is asked about at a time. The
// protocol refuses messages with more than 10,000 items, and what the machine
// answers has more of them than the question. Only a machine that never reports
// results gets this far; it must be able to connect all the same.
const maxPending = 1000

// HandleResult stores the result of a command, then confirms it to the machine.
// A machine that reports something else than one of its open commands only gets
// the confirmation. An error means that nothing is confirmed, as nothing is stored, or
// nobody knows whether it is: the connection has to be closed, so that the machine
// reports it again.
//
// For one machine, HandleResult, HandleState, Connected and Disconnected must be
// called one after the other, as the gateway does.
func (s *Service) HandleResult(ctx context.Context, machineID string, m *protocol.CommandResult) error {
	return s.settle(ctx, machineID, protocol.SeenCommand{
		CommandID: m.CommandID, OK: m.OK, Result: m.Result, Error: m.Error, PromptBinding: m.PromptBinding,
	})
}

func (s *Service) settle(ctx context.Context, machineID string, r protocol.SeenCommand) error {
	finish := func(outcome func(dbgen.Command) Outcome) error {
		return s.writeOpen(ctx, machineID, r.CommandID, func(ctx context.Context, tx *store.Tx, c dbgen.Command) error {
			return s.finish(ctx, tx, c, outcome(c))
		})
	}
	err := finish(func(c dbgen.Command) Outcome { return outcomeOf(c, r) })
	if store.IsContentError(err) {
		// The same would happen again each time the machine reports it.
		logFault("the database refuses the result of a command", machineID, r.CommandID, err)
		err = finish(func(dbgen.Command) Outcome { return failure("the result cannot be stored") })
	}
	if store.IsContentError(err) {
		logFault("a command cannot be finished", machineID, r.CommandID, err)
		return nil // not confirmed: the machine reports it again after the next connection
	}
	if err != nil {
		return fmt.Errorf("finish a command: %w", err)
	}

	err = s.sender.Send(machineID, &protocol.CommandResultAck{
		Type: protocol.CommandResultAckTypeCommandResultAck, CommandID: r.CommandID,
	})
	if err != nil && !errors.Is(err, edgegw.ErrOffline) {
		logFault("a result cannot be confirmed", machineID, r.CommandID, err)
	}
	s.wake(r.CommandID)
	return nil
}

// Connected asks the machine what has become of its open commands. It has to be
// called when a connection begins, before any of its messages is handled. After an
// error the connection has to be closed.
func (s *Service) Connected(ctx context.Context, machineID string) error {
	line := s.line(machineID)
	line.Lock()
	defer line.Unlock()
	ctx, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	open, err := s.look(ctx, line, machineID)
	if err != nil {
		return err
	}
	asked := append([]string{}, open[:min(len(open), maxPending)]...) // an empty list, not null
	if len(asked) < len(open) {
		slog.Warn("a machine has too many open commands to be asked about all of them",
			"machine", machineID, "open", len(open), "asked", len(asked))
	}
	err = s.sender.Send(machineID, &protocol.CommandsPending{
		Type: protocol.CommandsPendingTypeCommandsPending, CommandIDs: asked,
	})
	if err != nil {
		return fmt.Errorf("ask about the open commands: %w", err)
	}
	// The machine reads the question after everything that was sent before it, so
	// the answer counts for that too. It has to: some of it may have gone to a
	// connection that ended before its turn, for which the gateway has called
	// neither Connected nor Disconnected.
	clear(line.arriving)
	return nil
}

// Disconnected notes that the results of all open commands are unknown for now. It
// has to be called when a connection has ended, before the next one takes messages.
func (s *Service) Disconnected(ctx context.Context, machineID string) error {
	line := s.line(machineID)
	line.Lock()
	defer line.Unlock()
	ctx, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	clear(line.arriving) // what was still in the queue is lost
	_, err := s.look(ctx, line, machineID)
	return err
}

// look lists the open commands, the oldest first. Those that are not arriving are
// unknown from now on. The line has to be locked.
func (s *Service) look(ctx context.Context, line *line, machineID string) ([]string, error) {
	// At the end: whoever has read the number after that has not stored a command
	// yet, so the list cannot contain it.
	defer line.looks.Add(1)
	open, err := s.store.Read().ListOpenCommands(ctx, machineID)
	if err != nil {
		return nil, fmt.Errorf("list the open commands: %w", err)
	}
	lost := slices.DeleteFunc(slices.Clone(open), func(id string) bool {
		_, arrives := line.arriving[id]
		return arrives
	})
	// Only what is in the list. A command that was stored since then would wait for
	// an answer to a question that nobody has asked.
	return open, s.markUnknown(ctx, machineID, lost...)
}

// HandleState handles what the machine knows about the commands that Connected has
// asked about. An error means that the connection has to be closed, after which
// everything that is still open is settled anew.
func (s *Service) HandleState(ctx context.Context, machineID string, m *protocol.CommandsState) error {
	// First, as what has ended can depend on whether the machine is still busy with
	// something else: a cancel that has found no turn, on its prompt.
	if err := s.handleRunning(ctx, machineID, m.Running); err != nil {
		return err
	}
	for _, r := range m.Seen {
		if err := s.settle(ctx, machineID, r); err != nil {
			return err
		}
	}
	// In the order of their creation, which their ids have: a prompt must not come
	// after the command that cancels it.
	for _, id := range slices.Sorted(slices.Values(m.Unseen)) {
		if err := s.handleUnseen(ctx, machineID, id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) handleRunning(ctx context.Context, machineID string, running []string) error {
	if len(running) == 0 {
		return nil
	}
	reported := make(map[string]struct{}, len(running))
	for _, id := range running {
		reported[id] = struct{}{}
	}
	line := s.line(machineID)
	line.Lock()
	defer line.Unlock()
	ctx, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	open, err := s.store.Read().ListOpenCommands(ctx, machineID)
	if err != nil {
		return fmt.Errorf("list the open commands: %w", err)
	}
	confirmed := slices.DeleteFunc(open, func(id string) bool {
		_, found := reported[id]
		return !found
	})
	// Also those that count as sent already: whatever else the machine may say
	// about them, they are not undelivered.
	for _, id := range confirmed {
		line.arriving[id] = struct{}{}
	}
	return s.markSent(ctx, machineID, confirmed...)
}

// handleUnseen decides about a command that the machine had not got when it was
// asked.
func (s *Service) handleUnseen(ctx context.Context, machineID, id string) error {
	line := s.line(machineID)
	if line.arrives(id) {
		return nil // it was sent after the question, or the machine has it after all
	}
	// Until this is decided nobody else sends it: either its creator has done so
	// before the question, or Connected has made it unknown, see trySend.
	looks := line.looks.Load()
	err := s.writeOpen(ctx, machineID, id, func(ctx context.Context, tx *store.Tx, c dbgen.Command) error {
		wanted, err := s.stillWanted(ctx, tx, &c)
		if err != nil {
			return err
		}
		if !wanted {
			return s.finish(ctx, tx, c, undelivered())
		}
		// While the session is locked, so that nothing overtakes it.
		tx.AfterCommit(func() { s.send(ctx, c, looks) })
		return nil
	})
	if store.IsContentError(err) {
		logFault("a command that has not arrived cannot be settled", machineID, id, err)
		return nil
	}
	if err != nil {
		return fmt.Errorf("settle a command that has not arrived: %w", err)
	}
	s.wake(id)
	return nil
}

func (s *Service) stillWanted(ctx context.Context, tx *store.Tx, c *dbgen.Command) (bool, error) {
	if !s.now().Before(c.DeadlineAt) {
		return false, nil
	}
	fn := s.beforeResend[protocol.CommandKind(c.Kind)]
	if fn == nil {
		return true, nil
	}
	wanted, err := fn(ctx, tx, c)
	if err != nil {
		return false, fmt.Errorf("ask whether to send a command again: %w", err)
	}
	return wanted, nil
}

// Recover notes that the results of all open commands are unknown, as no machine
// is connected when the server starts. It has to be called before everything
// else.
func (s *Service) Recover(ctx context.Context) error {
	changed, err := s.store.Read().MarkAllCommandsUnknown(ctx)
	if err != nil {
		return fmt.Errorf("note that the results of commands are unknown: %w", err)
	}
	for _, c := range changed {
		s.tell(c)
	}
	return nil
}
