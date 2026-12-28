// Package commands sends the commands of the server to the machines: each is
// stored first, sent once that is committed, and settled with the machine after
// a connection has broken. No command is carried out twice, and none is called
// undelivered that could have been carried out.
package commands

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// maxMessage is what a machine accepts, in bytes.
const maxMessage = 4 << 20

// Sender is the connections of the machines, see edgegw.Gateway. Send returns at
// once: edgegw.ErrOffline without a usable connection, and any other error if no
// machine would ever accept the message.
type Sender interface {
	Send(machineID string, m protocol.CenterToEdge) error
	Online(machineID string) bool
}

// Options are the limits of the commands. Zero values stand for the defaults.
type Options struct {
	Deadline time.Duration // after it, a command that has not arrived is given up, 30 seconds
	RunLimit time.Duration // how long Run waits for a result, 75 seconds
	Timeout  time.Duration // for each access to the database, 10 seconds
}

type (
	finishedFunc func(ctx context.Context, tx *store.Tx, c dbgen.Command, o Outcome) error
	resendFunc   func(ctx context.Context, tx *store.Tx, c dbgen.Command) (send bool, err error)
)

// Service is the commands.
//
// Locks are taken in this order: the session, the line of the machine, a
// connection to the database. So whoever is in a transaction must not wait for
// a line.
type Service struct {
	store   *store.Store
	sender  Sender
	now     func() time.Time
	after   func(time.Duration) <-chan time.Time // time.After, for the limits of Run
	options Options

	finished     map[protocol.CommandKind]finishedFunc
	beforeResend map[protocol.CommandKind]resendFunc

	mu      sync.Mutex // only for the two maps, never held for long
	lines   map[string]*line
	waiters map[string]*waiter // by the id of the command
}

// New returns a Service that sends through sender.
func New(st *store.Store, sender Sender, now func() time.Time, o Options) *Service {
	o.Deadline = cmp.Or(o.Deadline, 30*time.Second)
	o.RunLimit = cmp.Or(o.RunLimit, 75*time.Second)
	o.Timeout = cmp.Or(o.Timeout, 10*time.Second)
	return &Service{
		store: st, sender: sender, now: now, after: time.After, options: o,
		finished: map[protocol.CommandKind]finishedFunc{}, beforeResend: map[protocol.CommandKind]resendFunc{},
		lines: map[string]*line{}, waiters: map[string]*waiter{},
	}
}

// OnFinished has fn called once for each command of this kind that ends, however
// it ends, in the transaction that stores the outcome. For a command of a session
// that is one of InSession, so fn may write to the session and publish. It must
// use the ctx and the tx that it is given. If it returns an error, the command
// has not ended: the connection of the machine is closed, and the result comes
// again. An error for which store.IsContentError is true would come again for
// ever; so instead the command fails, for which fn is called once more.
//
// There is one fn for each kind. It is not safe to call OnFinished once the
// server is running.
func (s *Service) OnFinished(kind protocol.CommandKind, fn func(ctx context.Context, tx *store.Tx, c dbgen.Command, o Outcome) error) {
	s.finished[kind] = fn
}

// BeforeResend has fn asked whether a command of this kind that a machine has
// not got is still to be sent. If not, it ends as undelivered. fn is called as
// the one of OnFinished is, and the same rules apply; what it writes is kept,
// whatever it answers.
func (s *Service) BeforeResend(kind protocol.CommandKind, fn func(ctx context.Context, tx *store.Tx, c dbgen.Command) (send bool, err error)) {
	s.beforeResend[kind] = fn
}

// Create stores a command as part of tx, and returns its id. It is sent once tx is
// committed; if the connection breaks just then, its status is unknown, until the
// machine is back. The errors for the user are machine_offline and
// machine_not_found, the latter also for a machine that is being removed; then
// nothing is written.
//
// A command with a sessionID has to be created in a transaction of InSession for
// that session. After deleting a session, use none.
func (s *Service) Create(ctx context.Context, tx *store.Tx, machineID string, sessionID *string, kind protocol.CommandKind, params any) (string, error) {
	encoded, err := encode(params)
	if err != nil {
		return "", fmt.Errorf("encode the parameters of a command: %s: %T", kind, err)
	}
	now := s.now()
	c := dbgen.Command{
		ID: ids.New(), MachineID: machineID, SessionID: sessionID, Kind: string(kind), Params: encoded,
		Status: string(protocol.CommandStatusPending), CreatedAt: now, DeadlineAt: now.Add(s.options.Deadline),
	}
	message, err := protocol.EncodeCenterToEdge(messageOf(c))
	if err != nil {
		return "", fmt.Errorf("a command is not valid: %s: %w", kind, err)
	}
	if len(message) > maxMessage {
		return "", fmt.Errorf("a command is too long: %s of %d bytes", kind, len(message))
	}

	// Looked up first, as inserting would wait for as long as a machine is being
	// deleted.
	if err := s.checkMachine(ctx, tx.Queries, machineID); err != nil {
		return "", err
	}
	looks := s.line(machineID).looks.Load()
	if !s.sender.Online(machineID) {
		return "", apierr.New(protocol.ErrorCodeMachineOffline, "the machine is offline")
	}
	err = tx.CreateCommand(ctx, dbgen.CreateCommandParams{
		ID: c.ID, MachineID: c.MachineID, SessionID: c.SessionID, Kind: c.Kind, Params: c.Params,
		CreatedAt: c.CreatedAt, DeadlineAt: c.DeadlineAt,
	})
	if err != nil {
		return "", fmt.Errorf("store the command: %w", err)
	}
	tx.AfterCommit(func() { s.send(ctx, c, looks) })
	return c.ID, nil
}

// checkMachine returns machine_not_found for a machine that does not exist or is
// being removed.
func (s *Service) checkMachine(ctx context.Context, q *dbgen.Queries, id string) error {
	notFound := apierr.New(protocol.ErrorCodeMachineNotFound, "machine not found")
	if !ids.Valid(id) {
		return notFound
	}
	row, err := q.GetMachine(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && len(row.CredentialHash) == 0 {
		return notFound
	}
	if err != nil {
		return fmt.Errorf("read the machine: %w", err)
	}
	return nil
}

// encode writes JSON without escaping <, > and &, which would make a text up to
// six times as long.
func encode(value any) (json.RawMessage, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value)
	return out.Bytes(), err
}

func messageOf(c dbgen.Command) *protocol.Command {
	return &protocol.Command{Type: "command", CommandID: c.ID, Kind: protocol.CommandKind(c.Kind), Params: c.Params}
}

// limited is for what has to be done although the caller may be gone, such as in
// an AfterCommit function.
func (s *Service) limited(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), s.options.Timeout)
}

// write runs fn in a transaction, for a command of a session in one of the
// session. Waiting for the session ends with ctx; once fn has begun, it goes on
// to the end, as with store.TxToEnd.
func (s *Service) write(ctx context.Context, sessionID *string, fn func(context.Context, *store.Tx) error) error {
	if sessionID == nil {
		return s.store.TxToEnd(ctx, s.options.Timeout, fn)
	}
	waiting, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	return s.store.InSession(waiting, *sessionID, func(tx *store.Tx, _ dbgen.Session) error {
		ctx, cancel := s.limited(ctx)
		defer cancel()
		return fn(ctx, tx)
	})
}

// writeOpen runs fn with a command, which stays locked meanwhile, as write does. It
// does nothing if the machine has no such command, or it has ended.
func (s *Service) writeOpen(ctx context.Context, machineID, id string, fn func(context.Context, *store.Tx, dbgen.Command) error) error {
	if !ids.Valid(id) {
		return nil
	}
	reading, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	c, err := s.store.Read().GetOpenCommand(reading, dbgen.GetOpenCommandParams{ID: id, MachineID: machineID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read the command: %w", err)
	}
	begun := false
	err = s.write(ctx, c.SessionID, func(ctx context.Context, tx *store.Tx) error {
		begun = true
		c, err := tx.LockOpenCommand(ctx, dbgen.LockOpenCommandParams{ID: id, MachineID: machineID})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("lock the command: %w", err)
		}
		return fn(ctx, tx, c)
	})
	if !begun && errors.Is(err, store.ErrNotFound) {
		return nil // deleted together with its session
	}
	return err
}

// finish stores how the command has ended, and everything that follows from it.
// It does nothing if the command has ended before.
func (s *Service) finish(ctx context.Context, tx *store.Tx, c dbgen.Command, o Outcome) error {
	params := dbgen.FinishCommandParams{ID: c.ID, Status: string(o.Status), Now: s.now()}
	if o.Result != nil {
		params.Result = &o.Result
	}
	if o.Err != nil {
		detail, err := encode(o.Err.Detail())
		if err != nil {
			return fmt.Errorf("encode the error of the command: %w", err)
		}
		params.Error = &detail
	}
	row, err := tx.FinishCommand(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("store the outcome of the command: %w", err)
	}
	if fn := s.finished[protocol.CommandKind(c.Kind)]; fn != nil {
		if err := fn(ctx, tx, row, o); err != nil {
			return fmt.Errorf("follow up the outcome of the command: %w", err)
		}
	}
	tx.AfterCommit(func() { s.tellEnd(row) })
	return nil
}
