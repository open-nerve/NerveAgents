//go:build integration

package store_test

import (
	"context"
	"net"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/moby/moby/client"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"

	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// ownPostgres is a PostgreSQL that belongs to one test, which kills it.
type ownPostgres struct {
	t         *testing.T
	container *postgres.PostgresContainer
	pool      *pgxpool.Pool
}

func newOwnPostgres(t *testing.T) *ownPostgres {
	t.Helper()
	ctx := testContext(t)
	container, err := postgres.Run(ctx, "postgres:18", postgres.BasicWaitStrategies(),
		// Nothing but a commit has the log written to the disk, and nobody but the test takes
		// the id of a transaction. So what is lost in a crash does not depend on luck.
		testcontainers.WithCmdArgs("-c", "wal_writer_delay=10s", "-c", "autovacuum=off"))
	testcontainers.CleanupContainer(t, container) // also if it has not started
	require.NoError(t, err)
	p := &ownPostgres{t: t, container: container}

	url, err := container.ConnectionString(ctx, "sslmode=disable")
	require.NoError(t, err)
	cfg, err := pgxpool.ParseConfig(url)
	require.NoError(t, err)
	cfg.ConnConfig.DialFunc = func(ctx context.Context, network, _ string) (net.Conn, error) {
		address, err := container.PortEndpoint(ctx, "5432/tcp", "") // another one after each start
		if err != nil {
			return nil, err
		}
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	p.pool, err = pgxpool.NewWithConfig(ctx, cfg)
	require.NoError(t, err)
	t.Cleanup(p.pool.Close)
	require.NoError(t, db.Migrate(ctx, p.pool))
	return p
}

// kill ends all of it at once, as if the machine had lost its power, and starts it again.
func (p *ownPostgres) kill() {
	docker, err := testcontainers.NewDockerClientWithOpts(p.t.Context())
	require.NoError(p.t, err)
	defer func() { _ = docker.Close() }()
	_, err = docker.ContainerKill(p.t.Context(), p.container.GetContainerID(), client.ContainerKillOptions{Signal: "KILL"})
	require.NoError(p.t, err)
	p.start()
}

// killProcess ends one process of the server, as the system does when there is no memory
// left. PostgreSQL then ends the others, and begins anew.
func (p *ownPostgres) killProcess() {
	conn, err := p.pool.Acquire(p.t.Context())
	require.NoError(p.t, err)
	defer conn.Release()
	pid := strconv.FormatUint(uint64(conn.Conn().PgConn().PID()), 10)
	code, _, err := p.container.Exec(p.t.Context(), []string{"bash", "-c", "kill -KILL " + pid})
	require.NoError(p.t, err)
	require.Zero(p.t, code)
	require.Eventually(p.t, func() bool { return conn.Ping(p.t.Context()) != nil }, timeout, time.Millisecond)
	p.wait()
}

// restart is an orderly one.
func (p *ownPostgres) restart() {
	require.NoError(p.t, p.container.Stop(p.t.Context(), new(timeout)))
	p.start()
}

func (p *ownPostgres) start() {
	require.NoError(p.t, p.container.Start(p.t.Context()))
	p.wait()
}

// wait returns when it answers again.
func (p *ownPostgres) wait() {
	p.pool.Reset()
	require.Eventually(p.t, func() bool { return p.pool.Ping(p.t.Context()) == nil }, timeout, 10*time.Millisecond)
}

// takeID has another writer change something, and returns the id of its transaction.
func (p *ownPostgres) takeID() (id string) {
	err := p.pool.QueryRow(p.t.Context(), `UPDATE session SET title = 'another' WHERE id = 'other' RETURNING pg_current_xact_id()::text`).Scan(&id)
	require.NoError(p.t, err)
	return id
}

// An id that was not on the disk when PostgreSQL crashed goes to somebody else, whose commit
// must not count as ours.
func TestInSession_TheDatabaseCrashesDuringTheCommit_NobodyCanTellWhatHasBecomeOfIt(t *testing.T) {
	p := newOwnPostgres(t)
	newSessions(t, p.pool, "s", "other")
	run := func(name string, test func(t *testing.T, u *unsure)) {
		t.Run(name, func(t *testing.T) {
			p.t = t
			u := newUnsureOn(t, p.pool)
			u.store.SetEndTimeout(time.Minute) // which is longer than anything takes here
			test(t, u)
		})
	}

	for name, crash := range map[string]func(){"all of it": p.kill, "one of its processes": p.killProcess} {
		run(name, func(t *testing.T, u *unsure) {
			before := u.title()
			var ours, taken string
			u.line.AtCommit(func(*testutil.LineConn) {
				crash()
				taken = p.takeID()
			})
			err := u.store.InSession(testContext(t), "s", func(tx *store.Tx, _ dbgen.Session) error {
				tx.Publish(push.Event{Message: "event"})
				tx.AfterCommit(func() { u.published.add("after commit") })
				require.NoError(t, setTitle(testContext(t), tx, "s", "lost"))
				mark, err := tx.GetTransactionMark(testContext(t))
				ours = mark.ID
				return err
			})
			assert.Equal(t, ours, taken, "otherwise this has tested nothing")
			assert.Equal(t, before, u.title())
			u.requireUnknown(err)
		})
	}

	// The database starts again while the store asks for a commit that it has carried out.
	meanwhile := func(u *unsure, to string, happens func()) error {
		u.line.BreakAtCommit(true, true)
		written := make(chan error, 1)
		go func() { written <- u.write(testContext(u.t), to) }()
		require.Eventually(u.t, func() bool { return u.line.Refused() > 0 }, timeout, time.Millisecond, "it does not ask")
		happens()
		u.line.Repair()
		err := testutil.Receive(u.t, "the end of the transaction", written)
		assert.Equal(u.t, to, u.title())
		return err
	}
	run("after it was carried out", func(_ *testing.T, u *unsure) { u.requireUnknown(meanwhile(u, "1", p.kill)) })
	run("and it was no crash", func(t *testing.T, u *unsure) {
		require.NoError(t, meanwhile(u, "2", p.restart))
		assert.Equal(t, []any{"event 2", "after commit 2"}, u.published.list)
	})
}
