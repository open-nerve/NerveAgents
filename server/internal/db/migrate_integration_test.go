//go:build integration

package db_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
	"github.com/pressly/goose/v3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

func open(t *testing.T) *pgxpool.Pool {
	pool, err := db.Open(context.Background(), testutil.EmptyDB(t))
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	return pool
}

func TestMigrate_FromEmpty_ReachesLatest_AndIsRepeatable(t *testing.T) {
	ctx, pool := context.Background(), open(t)
	v, err := db.CurrentVersion(ctx, pool)
	require.NoError(t, err)
	require.Zero(t, v)

	require.NoError(t, db.Migrate(ctx, pool))
	v, err = db.CurrentVersion(ctx, pool)
	require.NoError(t, err)
	assert.Equal(t, db.LatestVersion(), v)

	applied := count(t, pool, "goose_db_version")
	require.NoError(t, db.Migrate(ctx, pool))
	assert.Equal(t, applied, count(t, pool, "goose_db_version"))
}

func TestMigrate_ServersThatStartTogether_TakeTurns(t *testing.T) {
	ctx, pool := context.Background(), open(t)
	errs := make(chan error, 3)
	for range cap(errs) {
		go func() { errs <- db.Migrate(ctx, pool) }()
	}
	for range cap(errs) {
		assert.NoError(t, <-errs)
	}
	v, err := db.CurrentVersion(ctx, pool)
	require.NoError(t, err)
	assert.Equal(t, db.LatestVersion(), v)
}

func TestMigrate_DatabaseNewerThanBinary_Refuses(t *testing.T) {
	ctx, pool := context.Background(), open(t)
	require.NoError(t, db.Migrate(ctx, pool))
	_, err := pool.Exec(ctx, `INSERT INTO goose_db_version (version_id, is_applied) VALUES ($1, true)`, db.LatestVersion()+1)
	require.NoError(t, err)
	assert.ErrorIs(t, db.Migrate(ctx, pool), db.ErrDatabaseNewer)
}

func TestOpen_UnreachableDatabase_ErrorHidesPassword(t *testing.T) { // 重点检查 2
	_, err := db.Open(context.Background(), "postgres://na:super-secret-pw@127.0.0.1:1/na?connect_timeout=1")
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "super-secret-pw")
}

// A password that was not percent-encoded makes the driver read parts of it as
// the host or as another setting, and it then quotes them in its own errors.
func TestOpen_MalformedURL_ErrorHidesPasswordFragments(t *testing.T) { // 重点检查 2
	for name, url := range map[string]string{
		"at sign in password":   "postgres://na:first@leaked-part@127.0.0.1:1/na?connect_timeout=1",
		"slash after at sign":   "postgres://na:first@leaked-part/rest@127.0.0.1:1/na?connect_timeout=1",
		"space in key value":    "host=127.0.0.1 port=1 password=first leaked-part",
		"slash in URL password": "postgres://na:leaked-part/rest@127.0.0.1:1/na",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := db.Open(context.Background(), url)
			require.Error(t, err)
			assert.NotContains(t, err.Error(), "leaked-part")
		})
	}
}

// While an attempt goes on, it takes one of the connections that the pool can have.
func TestOpen_AnAttemptToConnect_EndsAfterFiveSecondsOrWhatTheURLSays(t *testing.T) {
	url := testutil.EmptyDB(t)
	for given, want := range map[string]time.Duration{
		url: 5 * time.Second, url + "&connect_timeout=2": 2 * time.Second, url + "&connect_timeout=60": time.Minute,
	} {
		pool, err := db.Open(t.Context(), given)
		require.NoError(t, err, given)
		assert.Equal(t, want, pool.Config().ConnConfig.ConnectTimeout, given)
		pool.Close()
	}
}

// Each removal holds a connection for as long as it takes to delete a history. The
// driver itself would allow only 4 on a small server.
func TestOpen_NumberOfConnections(t *testing.T) {
	url := testutil.EmptyDB(t)
	config, err := pgx.ParseConfig(url)
	require.NoError(t, err)
	keysAndValues := fmt.Sprintf("host=%s port=%d user=%s password=%s dbname=%s sslmode=disable",
		config.Host, config.Port, config.User, config.Password, config.Database)
	for given, want := range map[string]int32{
		url:                                  20,
		url + "&pool_max_conns=3":            3,
		url + "&pool_max_conns=50":           50,
		url + "&pool_min_conns=1":            20,
		keysAndValues:                        20,
		keysAndValues + " pool_max_conns=3 ": 3,
	} {
		pool, err := db.Open(t.Context(), given)
		require.NoError(t, err, given)
		assert.Equal(t, want, pool.Config().MaxConns, given)
		pool.Close()
	}
}

// Start at the actual previous release, including goose's identity sequence.
// Interrupt migration 3 after the ALTERs. Neither partial changes nor a new
// version may survive, and retrying must keep the old record numbers.
func TestMigrate_FromTwoAfterInterruption(t *testing.T) {
	ctx, pool := t.Context(), open(t)
	conn := stdlib.OpenDBFromPool(pool)
	defer func() { require.NoError(t, conn.Close()) }()
	provider, err := goose.NewProvider(goose.DialectPostgres, conn, os.DirFS("migrations"))
	require.NoError(t, err)
	_, err = provider.UpTo(ctx, 2)
	require.NoError(t, err)
	insertMachine(t, pool, "m")
	mustExec(t, pool, insertTurn, "t1", 1, nil)
	mustExec(t, pool, insertRecord, "t1", 7, nil, "approval_requested")
	mustExec(t, pool, insertApproval, "a1")
	mustExec(t, pool, "UPDATE session SET last_seq=7")
	mustExec(t, pool, "ALTER SEQUENCE record_id_seq RESTART WITH 83")
	mustExec(t, pool, "CREATE TABLE tool_call (blocked boolean)")
	require.Error(t, db.Migrate(ctx, pool))
	c := testutil.NewConsole(t, pool)
	assert.Equal(t, 2, c.Number("SELECT max(version_id) FROM goose_db_version"))
	assert.Zero(t, c.Number("SELECT count(*) FROM information_schema.columns WHERE table_name='turn' AND column_name='tool_mode'"))
	mustExec(t, pool, "DROP TABLE tool_call")
	for range 2 {
		require.NoError(t, db.Migrate(ctx, pool))
		require.Equal(t, 3, c.Number("SELECT max(version_id) FROM goose_db_version"))
		assert.Equal(t, 4, count(t, pool, "goose_db_version"))
		assert.Equal(t, 1, c.Number(`SELECT count(*) FROM session s JOIN turn t ON s.id=t.session_id
			JOIN record r ON r.turn_id=t.id JOIN approval a ON a.record_id=r.id
			WHERE s.last_seq=r.seq AND r.seq=7 AND r.id=1 AND a.approval_id='a1'
				AND t.tool_mode='legacy' AND NOT t.tool_incomplete AND a.call_key IS NULL
				AND a.segment_id IS NULL AND s.revision=t.revision AND t.revision=r.revision AND r.revision=0`))
		assert.Equal(t, 83, c.Number("SELECT last_value FROM record_id_seq WHERE NOT is_called"))
	}
}

// Create an interrupted first installation with the release's actual goose
// history, before any identity or user data has been written.
func incompleteInstall(t *testing.T, version int64) *pgxpool.Pool {
	t.Helper()
	pool := open(t)
	conn := stdlib.OpenDBFromPool(pool)
	defer func() { require.NoError(t, conn.Close()) }()
	p, err := goose.NewProvider(goose.DialectPostgres, conn, os.DirFS("migrations"))
	require.NoError(t, err)
	_, err = p.UpTo(t.Context(), version)
	require.NoError(t, err)
	return pool
}

func TestMigrate_InterruptedInitialInstall(t *testing.T) {
	for _, v := range []int64{1, 2} {
		t.Run(fmt.Sprint(v), func(t *testing.T) {
			pool := incompleteInstall(t, v)
			require.NoError(t, db.Initialize(t.Context(), pool))
			assert.Equal(t, 4, count(t, pool, "goose_db_version"))
			assert.Zero(t, count(t, pool, "account"))
		})
	}
	for name, change := range map[string]string{
		"account":               "INSERT INTO account VALUES (1,gen_random_uuid()::text,now())",
		"no account but in use": "INSERT INTO web_session VALUES ('test','',now(),now())",
		"corrupt history":       "UPDATE goose_db_version SET is_applied=false WHERE version_id=1",
		"wrong product":         "UPDATE schema_info SET value='other'",
	} {
		t.Run(name, func(t *testing.T) {
			pool := incompleteInstall(t, 2)
			mustExec(t, pool, change)
			require.ErrorIs(t, db.Initialize(t.Context(), pool), db.ErrUpgradeRequired)
			assert.Equal(t, 3, count(t, pool, "goose_db_version"))
		})
	}
}

func TestMigrate_RefusesDifferentSearchPath(t *testing.T) {
	pool := incompleteInstall(t, 2)
	mustExec(t, pool, "CREATE SCHEMA other; INSERT INTO account VALUES (1,gen_random_uuid()::text,now())")
	alternate, err := db.Open(t.Context(), pool.Config().ConnString()+"&search_path=other")
	require.NoError(t, err)
	defer alternate.Close()
	require.ErrorIs(t, db.Initialize(t.Context(), alternate), db.ErrUpgradeRequired)
	assert.Zero(t, testutil.NewConsole(t, pool).Number("SELECT count(*) FROM pg_class WHERE relnamespace='other'::regnamespace"))
	assert.Equal(t, 3, count(t, pool, "goose_db_version"))
}
