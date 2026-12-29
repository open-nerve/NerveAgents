//go:build integration

package store_test

import (
	"context"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// unsure is a store whose line to the database breaks, and the session "s" with the title
// "0".
type unsure struct {
	t         *testing.T
	pool      *pgxpool.Pool // which does not break
	line      testutil.Line
	store     *store.Store
	published messages
	unknown   int // how often OnOutcomeUnknown was called
	log       *testutil.Log
}

func newUnsure(t *testing.T) *unsure {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	return newUnsureOn(t, pool)
}

func newUnsureOn(t *testing.T, pool *pgxpool.Pool) *unsure {
	u := &unsure{t: t, pool: pool, log: testutil.CaptureLog(t)}
	u.store = store.New(u.line.Pool(t, u.pool, 2), publisherFunc(u.published.add))
	u.store.OnOutcomeUnknown(func() { u.unknown++ })
	t.Cleanup(func() { assert.Zero(t, u.unknown, "called for something that is known") })
	return u
}

func (u *unsure) write(ctx context.Context, to string) error {
	return u.store.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
		tx.Publish(push.Event{Message: "event " + to})
		tx.AfterCommit(func() { u.published.add("after commit " + to) })
		return setTitle(ctx, tx, "s", to)
	})
}

func (u *unsure) title() string { return title(u.t, dbgen.New(u.pool), "s") }

func TestInSession_TheConnectionBreaksDuringTheCommit_WhatHasHappenedCounts(t *testing.T) {
	u := newUnsure(t)
	u.line.BreakAtCommit(true, false)
	require.NoError(t, u.write(testContext(t), "carried out"), "the database has carried it out")
	assert.Equal(t, "carried out", u.title())
	assert.Equal(t, []any{"event carried out", "after commit carried out"}, u.published.list)

	u.published.list = nil
	u.line.BreakAtCommit(false, false)
	err := u.write(testContext(t), "lost")
	require.Error(t, err)
	assert.NotErrorIs(t, err, store.ErrOutcomeUnknown, "it is known that nothing has changed")
	assert.Equal(t, "carried out", u.title())
	assert.Empty(t, u.published.list)
	require.NoError(t, u.write(testContext(t), "again"))
	assert.Equal(t, "again", u.title())

	u.line.BreakAtCommit(true, true)
	err = u.store.Tx(testContext(t), func(*store.Tx) error { return nil })
	require.Error(t, err)
	assert.NotErrorIs(t, err, store.ErrOutcomeUnknown, "nothing was changed, so there is nothing to find out")
	assert.Zero(t, u.line.Refused())
}

func TestInSession_TheDatabaseIsBackInTime_WhatHasHappenedCounts(t *testing.T) {
	u := newUnsure(t)
	u.line.BreakAtCommit(true, true)
	written := make(chan error, 1)
	go func() { written <- u.write(testContext(t), "carried out") }()
	require.Eventually(t, func() bool { return u.line.Refused() > 2 }, timeout, time.Millisecond, "it does not ask again")
	u.line.Repair()
	require.NoError(t, testutil.Receive(t, "the end of the transaction", written))
	assert.Equal(t, []any{"event carried out", "after commit carried out"}, u.published.list)
}

// Whether or not it was carried out: the error is the same, and is no other one.
func TestInSession_NobodyCanTellWhatHasBecomeOfTheCommit(t *testing.T) {
	for name, carriedOut := range map[string]bool{"it was carried out": true, "it was not": false} {
		t.Run(name, func(t *testing.T) {
			u := newUnsure(t)
			u.store.SetEndTimeout(100 * time.Millisecond)
			u.line.BreakAtCommit(carriedOut, true)
			err := u.write(testContext(t), "1")
			u.requireUnknown(err)
			assert.Greater(t, u.line.Refused(), 1, "it was asked again and again")
			assert.Equal(t, map[bool]string{true: "1", false: "0"}[carriedOut], u.title())

			u.line.Repair()
			assertUsable(t, u.store, "s")
		})
	}
}

// The database can be asked, but does not know yet either.
func TestInSession_TheCommitTakesForEver_NobodyCanTellWhatBecomesOfIt(t *testing.T) {
	u := newUnsure(t)
	// The driver has the commit cancelled when it gives up, which must not help.
	_, err := u.pool.Exec(t.Context(), `CREATE FUNCTION held() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
			BEGIN PERFORM pg_advisory_xact_lock(1);
			EXCEPTION WHEN query_canceled THEN PERFORM pg_advisory_xact_lock(1); END;
			RETURN NULL;
		END $$;
		CREATE CONSTRAINT TRIGGER held AFTER UPDATE ON session DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION held()`)
	require.NoError(t, err)
	holder, err := u.pool.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = holder.Rollback(context.Background()) }() // if the test fails
	_, err = holder.Exec(t.Context(), `SELECT pg_advisory_xact_lock(1)`)
	require.NoError(t, err)

	u.store.SetEndTimeout(100 * time.Millisecond)
	u.requireUnknown(u.write(testContext(t), "1"))
	assert.Equal(t, "0", u.title())
	require.NoError(t, holder.Rollback(t.Context()))
	assert.Eventually(t, func() bool { return u.title() == "1" }, timeout, time.Millisecond, "it was carried out after all")
}

func TestInSession_TheServerStops_TheDatabaseIsAskedOnce(t *testing.T) {
	u := newUnsure(t)
	ctx, stop := testutil.Stoppable(t)
	write := func(to string) error {
		return u.store.InSessionToEnd(ctx, timeout, "s", func(ctx context.Context, tx *store.Tx, _ dbgen.Session) error {
			defer stop() // while it is going on
			return setTitle(ctx, tx, "s", to)
		})
	}
	u.line.BreakAtCommit(true, true)
	begun := time.Now()
	u.requireUnknown(write("1"))
	assert.Equal(t, 1, u.line.Refused())
	assert.Less(t, time.Since(begun), 5*time.Second, "it waits although the server stops")

	// It is still carried out if there is an answer.
	u.line.Repair()
	ctx, stop = testutil.Stoppable(t)
	u.line.BreakAtCommit(true, false)
	require.NoError(t, write("2"))
	assert.Equal(t, "2", u.title())
}

// It does not refuse, it says nothing. A stop has 30 seconds for everything.
func TestInSession_TheServerStopsWhileTheDatabaseIsSilent_DoesNotWaitLong(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	cfg := pool.Config()
	dial, silent, asked, over := cfg.ConnConfig.DialFunc, atomic.Bool{}, make(chan struct{}, 100), make(chan struct{})
	cfg.ConnConfig.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if silent.Load() {
			asked <- struct{}{}
			select {
			case <-ctx.Done():
			case <-over:
			}
			return nil, net.ErrClosed
		}
		return dial(ctx, network, addr)
	}
	hanging, err := pgxpool.NewWithConfig(t.Context(), cfg)
	require.NoError(t, err)
	t.Cleanup(hanging.Close)
	defer close(over)
	u := newUnsureOn(t, hanging)
	u.store.SetEndTimeout(time.Minute)

	ctx, stop := testutil.Stoppable(t)
	u.line.AtCommit(func(c *testutil.LineConn) {
		silent.Store(true)
		_ = c.Close()
	})
	written := make(chan error, 1)
	go func() { written <- u.write(ctx, "1") }()
	testutil.Receive(t, "a question that has no answer", asked)
	stop()
	u.requireUnknown(testutil.Receive(t, "the end of the transaction", written)) // for which it waits no minute
}

// requireUnknown checks that nobody can take the error for anything else, that nothing was
// published, and that this was said once.
func (u *unsure) requireUnknown(err error) {
	u.t.Helper()
	assert.Contains(u.t, u.log.String(), "nobody knows whether a commit was carried out")
	require.ErrorIs(u.t, err, store.ErrOutcomeUnknown)
	assert.NotErrorIs(u.t, err, context.Canceled)
	assert.NotErrorIs(u.t, err, context.DeadlineExceeded)
	assert.NotErrorIs(u.t, err, store.ErrNotFound)
	assert.False(u.t, store.IsContentError(err))
	assert.Empty(u.t, u.published.list)
	assert.Equal(u.t, 1, u.unknown)
	u.unknown = 0
}
