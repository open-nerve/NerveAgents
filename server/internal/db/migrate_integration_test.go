//go:build integration

package db_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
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
