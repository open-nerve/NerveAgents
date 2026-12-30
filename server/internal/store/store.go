// Package store runs the transactions of the server. It keeps the writes to a
// session in one order, and lets nothing out before it is committed.
package store

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/stopping"
)

// ErrNotFound means that there is no such row.
var ErrNotFound = errors.New("not found")

// ErrMachineRemoved is the ErrNotFound for a session that goes with its machine, which
// is being removed.
var ErrMachineRemoved = fmt.Errorf("the machine is being removed: %w", ErrNotFound)

// ErrOutcomeUnknown means that nobody knows whether a transaction was carried out: the
// commit had no answer, and the database could not be asked for it either, or has crashed
// and does not know. So this is neither a refusal nor a failure after which something can
// be tried again. After every other error of a transaction, nothing has changed.
var ErrOutcomeUnknown = errors.New("nobody knows whether this was carried out")

// Store gives access to the database and passes events on once they are true.
type Store struct {
	pool      *pgxpool.Pool
	publisher push.Publisher
	sessions  sessionLocks

	endTimeout time.Duration // how long a commit or a rollback may take
	onUnknown  func()        // see OnOutcomeUnknown
}

// New returns a Store that publishes through publisher.
func New(pool *pgxpool.Pool, publisher push.Publisher) *Store {
	return &Store{pool: pool, publisher: publisher, endTimeout: 10 * time.Second, onUnknown: func() {}}
}

// SetEndTimeout changes how long a commit or a rollback may take, and after that finding
// out what has become of a commit: 10 seconds each. It is not safe to call it once the
// Store is in use.
func (s *Store) SetEndTimeout(limit time.Duration) { s.endTimeout = limit }

// OnOutcomeUnknown has fn called for each transaction that ends with ErrOutcomeUnknown. If
// it was carried out after all, nobody learns of what it would have published, and nothing
// is done that was to follow. So fn has to see to it that everybody looks into the database
// again. It must not wait for anything, as a session can be locked. It is not safe to call
// OnOutcomeUnknown once the Store is in use.
func (s *Store) OnOutcomeUnknown(fn func()) { s.onUnknown = fn }

// Read returns the queries for use without a transaction. A change that is made with them
// can be carried out although it returns an error.
func (s *Store) Read() *dbgen.Queries { return dbgen.New(s.pool) }

// Publish passes on events that do not depend on a transaction.
func (s *Store) Publish(events ...push.Event) { s.publisher.Publish(events...) }

// Tx is a transaction in progress. It must not be used after the function that
// received it has returned.
type Tx struct {
	*dbgen.Queries
	events      []push.Event
	afterCommit []func()
}

// Publish passes the events on once the transaction is committed, and never if
// it is not.
func (tx *Tx) Publish(events ...push.Event) { tx.events = append(tx.events, events...) }

// AfterCommit has fn called once the transaction is committed and its events
// are published. The functions run one after the other, in this order. By then
// the transaction has given its connection back, but in InSession the session
// is still locked: fn must not take long, and must not call InSession for any
// session, as two writers could each wait for the session that the other has.
// The context of the caller may be cancelled by then.
func (tx *Tx) AfterCommit(fn func()) { tx.afterCommit = append(tx.afterCommit, fn) }

// Tx runs fn in a transaction. It is committed if fn returns nil; otherwise it
// is rolled back and Tx returns the error of fn. Whatever changes a session, its
// turns, records or approvals belongs in InSession instead.
//
// Once fn has returned nil, cancelling ctx no longer stops anything. If the
// connection breaks during the commit, Tx asks the database what has become of it.
// So an error means that nothing has changed, unless it is ErrOutcomeUnknown. Nothing
// is published then.
func (s *Store) Tx(ctx context.Context, fn func(*Tx) error) error {
	tx, err := s.commit(ctx, fn)
	if err != nil {
		return err
	}
	if len(tx.events) > 0 {
		s.publisher.Publish(tx.events...)
	}
	for _, fn := range tx.afterCommit {
		fn()
	}
	return nil
}

// TxToEnd is Tx for changes that have to be followed up, such as by closing a
// connection. Once it has begun, it does not stop when ctx is cancelled: the
// database could have carried the change out, and nobody would be told. Instead
// it has limit, and fn has to use the context that it is given. That also ends when
// the server stops, see package stopping; then the change is rolled back, unless it
// is being committed already.
func (s *Store) TxToEnd(ctx context.Context, limit time.Duration, fn func(context.Context, *Tx) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(stopping.Detach(ctx), limit)
	defer cancel()
	return s.Tx(ctx, func(tx *Tx) error { return fn(ctx, tx) })
}

// commit returns after the connection is back in the pool.
func (s *Store) commit(ctx context.Context, fn func(*Tx) error) (*Tx, error) {
	conn, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin a transaction: %w", err)
	}
	// If ctx were cancelled during the commit, its outcome would have to be asked for,
	// and rolling back would cost the connection. So not even a stop of the server ends
	// this.
	end := func(how func(context.Context) error) error {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.endTimeout)
		defer cancel()
		return how(ctx)
	}
	// Also when fn panics. After a commit this does nothing; if it fails, the
	// pool drops the connection, which ends the transaction too.
	defer func() { _ = end(conn.Rollback) }()

	tx := &Tx{Queries: dbgen.New(conn)}
	if err := fn(tx); err != nil {
		return nil, err
	}
	var ours dbgen.GetTransactionMarkRow // to ask for it later
	err = end(func(ctx context.Context) (err error) { ours, err = tx.GetTransactionMark(ctx); return err })
	if err != nil {
		return nil, fmt.Errorf("get the id of the transaction: %w", err)
	}
	if err := end(conn.Commit); err != nil {
		if ours.ID == "" { // it has not changed anything
			return nil, fmt.Errorf("commit: %w", err)
		}
		switch outcome := s.outcomeOf(ctx, ours); outcome {
		case committed:
			slog.Warn("a commit was carried out, but its answer was lost", "error", logsafe.Error(err))
		case aborted:
			return nil, fmt.Errorf("commit: %w", err)
		default:
			// Here, as whoever gets the error may be cut off before it can say why.
			slog.Error("nobody knows whether a commit was carried out", "error", logsafe.Error(err), "outcome", outcome)
			s.onUnknown()
			// Only the text of the cause. Callers look for refusals in an error, and for
			// the end of a context, and must not find one here.
			return nil, fmt.Errorf("commit: %w: %s", ErrOutcomeUnknown, logsafe.Error(err))
		}
	}
	return tx, nil
}

// What is known of a transaction whose commit had no answer.
const (
	committed = "committed"
	aborted   = "aborted"
	forgotten = "forgotten" // PostgreSQL has crashed since, see transaction.sql
	notAsked  = "the database cannot be asked"
)

// lastQuestion is how long asking for a transaction may take once the server stops. The
// database answers at once, or it is not there.
const lastQuestion = time.Second

// outcomeOf asks for a transaction whose commit had no answer, and returns one of the above,
// or what else PostgreSQL has said last. The database may still be busy with it, or start
// again. When the server stops, it is asked only once more.
//
// Without this, a request that has been carried out would be answered with an error, and
// carried out a second time when the client repeats it. What it has changed would not be
// published, and its command not be sent.
func (s *Store) outcomeOf(ctx context.Context, ours dbgen.GetTransactionMarkRow) string {
	ask := func(ctx context.Context) (status string, known bool) {
		status, err := s.Read().GetTransactionStatus(ctx, dbgen.GetTransactionStatusParams(ours))
		if err != nil {
			return notAsked, false
		}
		return status, status == committed || status == aborted || status == forgotten
	}
	untilItStops, cancel := context.WithTimeout(stopping.Detach(ctx), s.endTimeout)
	defer cancel()
	last := notAsked
	for untilItStops.Err() == nil {
		status, known := ask(untilItStops)
		if known {
			return status
		}
		last = status
		select {
		case <-time.After(20 * time.Millisecond):
		case <-untilItStops.Done():
		}
	}
	if stopping.Now(ctx) {
		once, cancel := context.WithTimeout(context.WithoutCancel(ctx), min(lastQuestion, s.endTimeout))
		defer cancel()
		last, _ = ask(once)
	}
	return last
}

// InSession runs fn as Tx does, while nobody else writes to the session, and
// gives it the session as it is now. The session stays locked until the events
// are published and the AfterCommit functions have returned. So the writes to a
// session, the ids of its records and its events all have the same order, and a
// page that asks for the records after a certain id misses none.
//
// It returns ErrNotFound if there is no such session, or it is removed, even if its
// data is still being deleted; it does not wait for that. fn may delete the session.
// Neither fn nor whoever else is in a transaction may call InSession: it would
// wait for a session while holding a connection. For AfterCommit functions see
// there.
func (s *Store) InSession(ctx context.Context, sessionID string, fn func(*Tx, dbgen.Session) error) error {
	return s.inSession(ctx, sessionID, func(context.Context, *Tx, string) error { return nil }, fn)
}

// inSession is InSession with something to do before the row of the session is
// locked.
func (s *Store) inSession(ctx context.Context, sessionID string, first func(context.Context, *Tx, string) error, fn func(*Tx, dbgen.Session) error) error {
	// The lock in memory comes first, so that those who wait have no connection,
	// and lasts longer than the lock on the row, which ends with the commit.
	unlock, err := s.sessions.lock(ctx, sessionID)
	if err != nil {
		return fmt.Errorf("wait for the session: %w", err)
	}
	defer unlock()

	return s.Tx(ctx, func(tx *Tx) error {
		if err := first(ctx, tx, sessionID); err != nil {
			return err
		}
		session, err := tx.LockSession(ctx, sessionID)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("lock the session: %w", err)
		}
		return fn(tx, session)
	})
}

// InSessionToEnd is InSession for changes that have to be followed up, as TxToEnd is
// Tx. Waiting for the session ends with ctx, or after limit. Once fn has begun, it
// has limit again, and has to use the context that it is given.
//
// It also keeps the machine of the session from being deleted meanwhile. If that has
// begun already, it returns ErrMachineRemoved at once: the deletion has the rows of
// the sessions, and can take minutes.
func (s *Store) InSessionToEnd(ctx context.Context, limit time.Duration, sessionID string, fn func(context.Context, *Tx, dbgen.Session) error) error {
	waiting, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	return s.inSession(waiting, sessionID, keepMachine, func(tx *Tx, session dbgen.Session) error {
		ctx, cancel := context.WithTimeout(stopping.Detach(ctx), limit)
		defer cancel()
		return fn(ctx, tx, session)
	})
}

func keepMachine(ctx context.Context, tx *Tx, sessionID string) error {
	kept, err := tx.KeepMachineOfSession(ctx, sessionID)
	if err != nil {
		return fmt.Errorf("keep the machine of the session: %w", err)
	}
	if kept > 0 {
		return nil
	}
	if _, err := tx.GetSession(ctx, sessionID); errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	} else if err != nil {
		return fmt.Errorf("read the session: %w", err)
	}
	return ErrMachineRemoved
}

// NewSessionToEnd runs fn, which stores a new session with this id, as TxToEnd does.
// As in InSession, nobody else writes to the session before its events are
// published, although others can see it as soon as it is committed.
func (s *Store) NewSessionToEnd(ctx context.Context, limit time.Duration, sessionID string, fn func(context.Context, *Tx) error) error {
	unlock, err := s.sessions.lock(ctx, sessionID) // nobody else knows the id yet
	if err != nil {
		return fmt.Errorf("lock the new session: %w", err)
	}
	defer unlock()
	return s.TxToEnd(ctx, limit, fn)
}

// IsContentError reports whether the database refused what it was given, so that
// trying again is pointless, but works as such. The message of such an error may
// quote the content: only its code belongs in the log.
func IsContentError(err error) bool {
	var refused *pgconn.PgError
	return errors.As(err, &refused) && len(refused.Code) == 5 &&
		slices.Contains([]string{
			"22", // data exception
			"23", // integrity constraint violation
			"54", // program limit exceeded
		}, refused.Code[:2])
}

// Snapshot gives fn a single read-only view across multiple queries. It
// doesn't take a session lock. The caller must bound its work and must not
// hold the connection while writing to the user.
func (s *Store) Snapshot(ctx context.Context, fn func(*dbgen.Queries) error) error {
	opts := pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
	return pgx.BeginTxFunc(ctx, s.pool, opts, func(tx pgx.Tx) error { return fn(dbgen.New(tx)) })
}
