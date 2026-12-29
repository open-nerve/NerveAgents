//go:build integration

package testutil

import (
	"context"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/db"
)

func TestMain(m *testing.M) { os.Exit(Main(m)) }

func TestNewDB_EachTestHasItsOwn_WithTheLatestSchema(t *testing.T) {
	ctx := context.Background()
	first, second := NewDB(t), NewDB(t)
	version, err := db.CurrentVersion(ctx, second)
	require.NoError(t, err)
	assert.Equal(t, db.LatestVersion(), version)

	_, err = first.Exec(ctx, `UPDATE schema_info SET value = 'changed'`)
	require.NoError(t, err)
	var value string
	require.NoError(t, second.QueryRow(ctx, `SELECT value FROM schema_info`).Scan(&value))
	assert.Equal(t, "nerveagents", value)
}

func TestNewDB_IsDroppedWhenTheTestEnds(t *testing.T) {
	ctx := context.Background()
	var name string
	require.True(t, t.Run("uses a database", func(t *testing.T) {
		require.NoError(t, NewDB(t).QueryRow(ctx, `SELECT current_database()`).Scan(&name))
	}))
	var there bool
	require.NoError(t, NewDB(t).QueryRow(ctx,
		`SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1)`, name).Scan(&there))
	assert.False(t, there)
}
