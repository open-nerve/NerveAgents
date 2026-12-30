//go:build integration

package store_test

import (
	"context"
	"errors"
	"os"
	"strconv"
	"sync"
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

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

// timeout ends a test that would otherwise hang.
const timeout = 20 * time.Second

func testContext(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	t.Cleanup(cancel)
	return ctx
}

// publisherFunc is a push.Publisher that is called for each event.
type publisherFunc func(message any)

func (f publisherFunc) Publish(events ...push.Event) {
	for _, event := range events {
		f(event.Message)
	}
}

func ignore(any) {}

// messages keeps what was published.
type messages struct {
	mu   sync.Mutex
	list []any
}

func (m *messages) add(message any) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.list = append(m.list, message)
}

func newSessions(t *testing.T, pool *pgxpool.Pool, ids ...string) {
	t.Helper()
	_, err := pool.Exec(t.Context(), `
		WITH m AS (INSERT INTO machine (id, name, credential_hash, created_at) VALUES ('m', 'm', 'hash', now()) RETURNING id),
		     p AS (INSERT INTO project (id, machine_id, path, name, created_at) SELECT 'p', id, '/p', 'p', now() FROM m RETURNING id)
		INSERT INTO session (id, project_id, agent, title, chosen_options, created_at, updated_at)
		SELECT s, p.id, 'codex', '0', '{}', now(), now() FROM p, unnest($1::text[]) s`, ids)
	require.NoError(t, err)
}

// withOneConnection returns a pool for the same database that has a single
// connection, so that whoever does not return it blocks everybody else.
func withOneConnection(t *testing.T, pool *pgxpool.Pool) *pgxpool.Pool {
	t.Helper()
	cfg := pool.Config()
	cfg.MaxConns = 1
	single, err := pgxpool.NewWithConfig(t.Context(), cfg)
	require.NoError(t, err)
	t.Cleanup(func() {
		// Close would wait for it for ever.
		if assert.Zero(t, single.Stat().AcquiredConns(), "the connection was not given back") {
			single.Close()
		}
	})
	return single
}

func setTitle(ctx context.Context, tx *store.Tx, session, title string) error {
	return tx.SetSessionTitle(ctx, dbgen.SetSessionTitleParams{ID: session, Title: &title})
}

func title(t *testing.T, q *dbgen.Queries, session string) string {
	t.Helper()
	found, err := q.GetSession(testContext(t), session)
	require.NoError(t, err)
	return *found.Title
}

// assertUsable checks that neither the session nor a connection is still taken.
func assertUsable(t *testing.T, st *store.Store, session string) {
	t.Helper()
	assert.NoError(t, st.InSession(testContext(t), session, func(*store.Tx, dbgen.Session) error { return nil }))
}

// assertTaken checks that a writer has the session: another one waits for it,
// and gives up at once when it is cancelled.
func assertTaken(t *testing.T, st *store.Store, session, by string) {
	t.Helper()
	ctx, cancel := context.WithCancel(testContext(t))
	defer cancel()
	ended := make(chan error, 1)
	go func() {
		ended <- st.InSession(ctx, session, func(*store.Tx, dbgen.Session) error { return nil })
	}()
	assert.Eventually(t, func() bool { return st.Writers(session) == 2 || len(ended) > 0 },
		timeout, time.Millisecond, "%s: nobody waits", by)
	cancel()
	select {
	case err := <-ended:
		assert.ErrorIs(t, err, context.Canceled, "%s: the session was free", by)
	case <-time.After(timeout):
		t.Errorf("%s: a cancelled writer still waits", by)
	}
}

// occupy starts a writer that has the session until release is called.
func occupy(t *testing.T, st *store.Store, session string) (release func()) {
	t.Helper()
	entered, finish, ended := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		ended <- st.InSession(testContext(t), session, func(*store.Tx, dbgen.Session) error {
			close(entered)
			<-finish
			return nil
		})
	}()
	select {
	case <-entered:
	case err := <-ended:
		t.Fatalf("the first writer did not get the session: %v", err)
	}
	return func() {
		t.Helper()
		close(finish)
		require.NoError(t, <-ended)
	}
}

// The title counts the writes: each one adds 1 to what it finds.
func TestInSession_ConcurrentWriters_SeeEachOther_AndEventsComeInTheOrderOfTheCommits(t *testing.T) {
	const writers, writes = 2, 200
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	var published messages
	st := store.New(pool, publisherFunc(published.add))

	var wg sync.WaitGroup
	for range writers {
		wg.Go(func() {
			for range writes {
				err := st.InSession(ctx, "s", func(tx *store.Tx, session dbgen.Session) error {
					n, err := strconv.Atoi(*session.Title)
					if err != nil {
						return err
					}
					tx.Publish(push.Event{Message: n + 1})
					return setTitle(ctx, tx, "s", strconv.Itoa(n+1))
				})
				if !assert.NoError(t, err) {
					return
				}
			}
		})
	}
	wg.Wait()

	want := make([]any, writers*writes)
	for i := range want {
		want[i] = i + 1
	}
	assert.Equal(t, want, published.list)
	assert.Equal(t, strconv.Itoa(writers*writes), title(t, st.Read(), "s"))
}

func TestInSession_AfterTheCommit_PublishesThenRunsAfterCommit_AndOnlyThenLetsTheNextOneIn(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	var (
		st    *store.Store
		steps []string
	)
	step := func(name string) {
		steps = append(steps, name)
		assert.Equal(t, "written", title(t, dbgen.New(pool), "s"), "%s before the commit", name)
		assertTaken(t, st, "s", name)
	}
	st = store.New(pool, publisherFunc(func(message any) { step(message.(string)) }))

	require.NoError(t, st.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
		tx.AfterCommit(func() { step("first") })
		tx.Publish(push.Event{Message: "event 1"}, push.Event{Message: "event 2"})
		tx.AfterCommit(func() { step("second") })
		tx.Publish(push.Event{Message: "event 3"})
		return setTitle(ctx, tx, "s", "written")
	}))

	assert.Equal(t, []string{"event 1", "event 2", "event 3", "first", "second"}, steps)
	assertUsable(t, st, "s")
}

// With a single connection, AfterCommit only gets one if the transaction and
// the writers that wait for the session have none.
func TestInSession_AfterCommitAndWaitingWriters_HoldNoConnection(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	pool = withOneConnection(t, pool)
	st := store.New(pool, publisherFunc(ignore))

	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			err := st.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
				tx.AfterCommit(func() { assert.NoError(t, pool.Ping(ctx)) })
				return nil
			})
			assert.NoError(t, err)
		})
	}
	wg.Wait()
}

func TestInSession_SessionsDoNotWaitForEachOther(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s1", "s2")
	st := store.New(pool, publisherFunc(ignore))

	release := occupy(t, st, "s1")
	assertUsable(t, st, "s2")
	release()
}

// The row is locked too, for writers that do not share the lock in memory.
func TestInSession_WriterOfAnotherProcess_Waits(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	st, other := store.New(pool, publisherFunc(ignore)), store.New(pool, publisherFunc(ignore))

	var wg sync.WaitGroup
	found := make(chan string, 1)
	require.NoError(t, st.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
		wg.Go(func() {
			assert.NoError(t, other.InSession(ctx, "s", func(_ *store.Tx, session dbgen.Session) error {
				found <- *session.Title
				return nil
			}))
		})
		require.Eventually(t, func() bool {
			var waiting bool
			err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_stat_activity
				WHERE datname = current_database() AND wait_event_type = 'Lock')`).Scan(&waiting)
			return len(found) > 0 || err == nil && waiting
		}, timeout, 5*time.Millisecond)
		return setTitle(ctx, tx, "s", "written")
	}))
	wg.Wait()
	close(found)
	assert.Equal(t, "written", <-found)
}

func TestInSession_NothingHappensUnlessTheTransactionIsCommitted(t *testing.T) {
	failure := errors.New("refused")
	for name, tc := range map[string]struct {
		fn    func(ctx context.Context, tx *store.Tx) error
		check func(t *testing.T, err error)
	}{
		"error": {
			func(context.Context, *store.Tx) error { return failure },
			func(t *testing.T, err error) { assert.Equal(t, failure, err) },
		},
		"error of the content": {
			func(ctx context.Context, tx *store.Tx) error { return setTitle(ctx, tx, "s", "\x00") },
			func(t *testing.T, err error) { assert.True(t, store.IsContentError(err), "%v", err) },
		},
		"commit refused": {
			// After an error that fn keeps to itself, PostgreSQL rolls back.
			func(ctx context.Context, tx *store.Tx) error { _ = setTitle(ctx, tx, "s", "\x00"); return nil },
			func(t *testing.T, err error) { assert.Error(t, err) },
		},
		"panic": {
			func(context.Context, *store.Tx) error { panic(failure) },
			func(t *testing.T, err error) { assert.Equal(t, failure, err) },
		},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, pool := testContext(t), testutil.NewDB(t)
			newSessions(t, pool, "s")
			var published messages
			st := store.New(withOneConnection(t, pool), publisherFunc(published.add))

			err := func() (err error) {
				defer func() {
					if thrown := recover(); thrown != nil {
						err = thrown.(error)
					}
				}()
				return st.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
					tx.Publish(push.Event{Message: "event"})
					tx.AfterCommit(func() { published.add("after commit") })
					require.NoError(t, setTitle(ctx, tx, "s", "written"))
					return tc.fn(ctx, tx)
				})
			}()

			tc.check(t, err)
			assert.Empty(t, published.list)
			assert.Equal(t, "0", title(t, st.Read(), "s"))
			assertUsable(t, st, "s")
		})
	}
}

func TestInSession_CancelledOnceTheWorkIsDone_StillFinishes(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	var published messages
	st := store.New(pool, publisherFunc(published.add))

	ctx, cancel := context.WithCancel(testContext(t))
	require.NoError(t, st.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
		tx.Publish(push.Event{Message: "event"})
		tx.AfterCommit(func() { published.add("after commit") })
		err := setTitle(ctx, tx, "s", "written")
		cancel()
		return err
	}))
	assert.Equal(t, []any{"event", "after commit"}, published.list)
	assert.Equal(t, "written", title(t, st.Read(), "s"))
}

func TestInSession_CommitThatHangs_IsGivenUp(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	// A deferred trigger runs as part of the commit. It sleeps for less than the
	// usual limit, so that the commit succeeds if the one set here is ignored.
	_, err := pool.Exec(ctx, `
		CREATE FUNCTION hang() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(5); RETURN NULL; END';
		CREATE CONSTRAINT TRIGGER hang AFTER UPDATE ON session
			DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hang()`)
	require.NoError(t, err)
	var published messages
	st := store.New(withOneConnection(t, pool), publisherFunc(published.add))

	// The timeout also covers opening a fresh connection to resolve the outcome.
	// Allow for that round trip even when parallel tests are creating databases.
	st.SetEndTimeout(500 * time.Millisecond)
	err = st.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
		tx.Publish(push.Event{Message: "event"})
		tx.AfterCommit(func() { published.add("after commit") })
		return setTitle(ctx, tx, "s", "written")
	})

	assert.ErrorIs(t, err, context.DeadlineExceeded)
	assert.Empty(t, published.list)
	st.SetEndTimeout(timeout) // the next commit does not hang, but may be slow
	assertUsable(t, st, "s")
}

func TestInSession_NoSuchSession(t *testing.T) {
	st := store.New(testutil.NewDB(t), publisherFunc(ignore))
	err := st.InSession(testContext(t), "s", func(*store.Tx, dbgen.Session) error {
		t.Error("called without a session")
		return nil
	})
	assert.ErrorIs(t, err, store.ErrNotFound)
}

// Deleting a removed session can take minutes, and keeps its row locked.
func TestInSession_RemovedSession_IsNotThere_AndNobodyWaitsForItsDeletion(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	st := store.New(pool, publisherFunc(ignore))
	require.NoError(t, st.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
		return tx.MarkSessionRemoved(ctx, dbgen.MarkSessionRemovedParams{ID: "s", Now: time.Now()})
	}))
	require.NoError(t, st.Tx(ctx, func(tx *store.Tx) error {
		_, err := tx.DeleteSession(ctx, "s")
		assert.ErrorIs(t, st.InSession(ctx, "s", func(*store.Tx, dbgen.Session) error {
			t.Error("called for a removed session")
			return nil
		}), store.ErrNotFound)
		return err
	}))
}

// Neither may a user wait for the deletion of a machine, which has the rows of its
// sessions.
func TestInSessionToEnd_MachineIsBeingRemoved_IsAnErrorAtOnce(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	console := testutil.NewConsole(t, pool)
	console.Execute(`UPDATE machine SET credential_hash = ''`)
	st := store.New(pool, publisherFunc(ignore))
	enter := func(id string) error {
		return st.InSessionToEnd(ctx, 5*time.Second, id, func(context.Context, *store.Tx, dbgen.Session) error {
			t.Error("called for a machine that is being removed")
			return nil
		})
	}
	assert.ErrorIs(t, enter("s"), store.ErrMachineRemoved, "its credential is revoked")
	release := console.Lock(`DELETE FROM machine`)
	assert.ErrorIs(t, enter("s"), store.ErrMachineRemoved)
	release()
	for _, id := range []string{"s", "other"} {
		err := enter(id)
		assert.ErrorIs(t, err, store.ErrNotFound)
		assert.NotErrorIs(t, err, store.ErrMachineRemoved)
	}
}

func TestInSessionToEnd_MachineCannotBeDeletedMeanwhile(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	console := testutil.NewConsole(t, pool)
	st := store.New(pool, publisherFunc(ignore))
	deleted := make(chan error, 1)
	require.NoError(t, st.InSessionToEnd(ctx, time.Minute, "s", func(ctx context.Context, tx *store.Tx, _ dbgen.Session) error {
		go func() {
			_, err := pool.Exec(t.Context(), `DELETE FROM machine`)
			deleted <- err
		}()
		console.WaitForBlocked(1)
		assert.Equal(t, 1, console.Number(`SELECT count(*) FROM (SELECT FROM machine FOR KEY SHARE SKIP LOCKED) m`), "it has the machine already")
		return setTitle(ctx, tx, "s", "written")
	}))
	assert.NoError(t, testutil.Receive(t, "the deletion", deleted))
}

func TestNewSessionToEnd_OthersWaitUntilItIsAnnounced(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool)
	var st *store.Store
	var published messages
	written := make(chan error, 1)
	st = store.New(pool, publisherFunc(func(message any) {
		if message == "created" { // others can see it already
			go func() {
				written <- st.InSession(ctx, "s", func(tx *store.Tx, _ dbgen.Session) error {
					tx.Publish(push.Event{Message: "changed"})
					return nil
				})
			}()
			assert.Eventually(t, func() bool { return st.Writers("s") == 2 || len(written) > 0 }, timeout, time.Millisecond)
		}
		published.add(message)
	}))
	leaving, leave := context.WithCancel(ctx)
	require.NoError(t, st.NewSessionToEnd(leaving, time.Minute, "s", func(ctx context.Context, tx *store.Tx) error {
		leave() // once begun, it goes on
		tx.Publish(push.Event{Message: "created"})
		return tx.CreateSession(ctx, dbgen.CreateSessionParams{ID: "s", ProjectID: "p", Agent: "codex", ChosenOptions: []byte("{}"), Now: time.Now()})
	}))
	require.NoError(t, testutil.Receive(t, "the other writer", written))
	assert.Equal(t, []any{"created", "changed"}, published.list)
	assertUsable(t, st, "s")
}

func TestInSession_MayDeleteTheSession(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	var published messages
	st := store.New(pool, publisherFunc(published.add))
	remove := func(tx *store.Tx, _ dbgen.Session) error {
		tx.Publish(push.Event{Message: "removed"})
		_, err := tx.DeleteSession(ctx, "s")
		return err
	}

	require.NoError(t, st.InSession(ctx, "s", remove))
	assert.ErrorIs(t, st.InSession(ctx, "s", remove), store.ErrNotFound)
	assert.Equal(t, []any{"removed"}, published.list)
}

func TestInSession_CancelledWhileAnotherWriterHasTheSession_ReturnsAtOnce(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	st := store.New(pool, publisherFunc(ignore))

	release := occupy(t, st, "s")
	assertTaken(t, st, "s", "first writer")
	release()
	assertUsable(t, st, "s")
}

func TestTx_PublishesOnlyAfterACommit(t *testing.T) {
	ctx, pool := testContext(t), testutil.NewDB(t)
	newSessions(t, pool, "s")
	var published messages
	st := store.New(pool, publisherFunc(func(message any) {
		published.add(message)
		published.add(title(t, dbgen.New(pool), "s"))
	}))
	write := func(result error) error {
		return st.Tx(ctx, func(tx *store.Tx) error {
			tx.Publish(push.Event{Message: "event"})
			tx.AfterCommit(func() { published.add("after commit") })
			return errors.Join(setTitle(ctx, tx, "s", "written"), result)
		})
	}

	failure := errors.New("refused")
	require.ErrorIs(t, write(failure), failure)
	assert.Empty(t, published.list)
	assert.Equal(t, "0", title(t, st.Read(), "s"))

	require.NoError(t, write(nil))
	assert.Equal(t, []any{"event", "written", "after commit"}, published.list)
}

func TestPublish_WithoutATransaction(t *testing.T) {
	var published messages
	store.New(nil, publisherFunc(published.add)).Publish(push.Event{Message: 1}, push.Event{Message: 2})
	assert.Equal(t, []any{1, 2}, published.list)
}

func TestTxToEnd_OnceBegun_DoesNotStopWithItsCaller(t *testing.T) {
	pool := testutil.NewDB(t)
	st := store.New(pool, testutil.NewRecorder(t))

	ctx, cancel := context.WithCancel(t.Context())
	require.NoError(t, st.TxToEnd(ctx, time.Minute, func(ctx context.Context, tx *store.Tx) error {
		cancel()
		return tx.CreateAccount(ctx, dbgen.CreateAccountParams{PasswordHash: "h", Now: time.Now()})
	}))
	_, err := st.Read().GetPasswordHash(t.Context())
	require.NoError(t, err)

	err = st.TxToEnd(ctx, time.Minute, func(context.Context, *store.Tx) error {
		t.Error("begins although the caller is gone")
		return nil
	})
	require.ErrorIs(t, err, context.Canceled)

	err = st.TxToEnd(t.Context(), 50*time.Millisecond, func(ctx context.Context, _ *store.Tx) error {
		<-ctx.Done()
		return ctx.Err()
	})
	require.ErrorIs(t, err, context.DeadlineExceeded)
}

func TestInSessionToEnd_OnceBegun_DoesNotStopWithItsCaller(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	st := store.New(pool, testutil.NewRecorder(t))

	ctx, cancel := context.WithCancel(t.Context())
	require.NoError(t, st.InSessionToEnd(ctx, time.Minute, "s", func(ctx context.Context, tx *store.Tx, before dbgen.Session) error {
		assert.Equal(t, "0", *before.Title)
		cancel()
		return setTitle(ctx, tx, "s", "1")
	}))
	assert.Equal(t, "1", title(t, st.Read(), "s"))

	begins := func(context.Context, *store.Tx, dbgen.Session) error {
		t.Error("begins although somebody else has the session")
		return nil
	}
	release := occupy(t, st, "s")
	require.ErrorIs(t, st.InSessionToEnd(ctx, time.Minute, "s", begins), context.Canceled)
	require.ErrorIs(t, st.InSessionToEnd(t.Context(), 50*time.Millisecond, "s", begins), context.DeadlineExceeded)
	release()

	err := st.InSessionToEnd(t.Context(), 50*time.Millisecond, "s", func(ctx context.Context, _ *store.Tx, _ dbgen.Session) error {
		<-ctx.Done()
		return ctx.Err()
	})
	require.ErrorIs(t, err, context.DeadlineExceeded)
	assertUsable(t, st, "s")
}

// toEnd is all that goes on when its caller is gone.
func toEnd(st *store.Store) map[string]func(context.Context, func(context.Context, *store.Tx) error) error {
	return map[string]func(context.Context, func(context.Context, *store.Tx) error) error{
		"without a session": func(ctx context.Context, fn func(context.Context, *store.Tx) error) error {
			return st.TxToEnd(ctx, time.Hour, fn)
		},
		"in a session": func(ctx context.Context, fn func(context.Context, *store.Tx) error) error {
			return st.InSessionToEnd(ctx, time.Hour, "s", func(ctx context.Context, tx *store.Tx, _ dbgen.Session) error { return fn(ctx, tx) })
		},
		"for a new session": func(ctx context.Context, fn func(context.Context, *store.Tx) error) error {
			return st.NewSessionToEnd(ctx, time.Hour, "new", fn)
		},
	}
}

func TestToEnd_TheServerStops_IsCutOffAndRolledBack(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	console := testutil.NewConsole(t, pool)
	var published messages
	st := store.New(pool, publisherFunc(published.add))
	for name, run := range toEnd(st) {
		t.Run(name, func(t *testing.T) {
			ctx, stop := testutil.Stoppable(t)
			release := console.Lock(`UPDATE project SET name = 'held'`)
			defer release()
			ended := make(chan error, 1)
			go func() {
				ended <- run(ctx, func(ctx context.Context, tx *store.Tx) error {
					tx.Publish(push.Event{Message: "changed"})
					if err := setTitle(ctx, tx, "s", "changed"); err != nil {
						return err
					}
					_, err := tx.RenameProject(ctx, dbgen.RenameProjectParams{ID: "p", Name: "changed"})
					return err
				})
			}()
			console.WaitForBlocked(1)
			testutil.MustWait(t, ended)
			stop()
			assert.ErrorIs(t, testutil.Receive(t, "the end", ended), context.Canceled)
			console.WaitForBlocked(0) // the database does not go on by itself either
			assert.Equal(t, "0", title(t, st.Read(), "s"))
			assert.Empty(t, published.list)
		})
	}
}

// What is decided is also carried out: if the commit were cut off, nobody would know
// whether the database has done it.
func TestToEnd_TheServerStopsBeforeTheCommit_IsCommittedAndPublished(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	var published messages
	st := store.New(pool, publisherFunc(published.add))
	for name, run := range toEnd(st) {
		ctx, stop := testutil.Stoppable(t)
		require.NoError(t, run(ctx, func(ctx context.Context, tx *store.Tx) error {
			tx.Publish(push.Event{Message: name})
			defer func() { <-ctx.Done() }()
			defer stop()
			return setTitle(ctx, tx, "s", name)
		}), name)
		assert.Equal(t, name, title(t, st.Read(), "s"))
		assert.Equal(t, name, published.list[len(published.list)-1])
	}
}

func TestInSessionToEnd_TheServerStopsWhileItWaitsForTheSession_ReturnsAtOnce(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	st := store.New(pool, testutil.NewRecorder(t))
	defer occupy(t, st, "s")()
	ctx, stop := testutil.Stoppable(t)
	ended := make(chan error, 1)
	go func() {
		ended <- st.InSessionToEnd(ctx, time.Hour, "s", func(context.Context, *store.Tx, dbgen.Session) error { return nil })
	}()
	require.Eventually(t, func() bool { return st.Writers("s") == 2 }, timeout, time.Millisecond)
	stop()
	assert.ErrorIs(t, testutil.Receive(t, "the end", ended), context.Canceled)
}
