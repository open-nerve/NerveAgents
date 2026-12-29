//go:build integration

package testutil

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Console is somebody who works in the database directly, beside the server.
type Console struct {
	t    testing.TB
	pool *pgxpool.Pool
}

// NewConsole returns a Console for the database of pool.
func NewConsole(t testing.TB, pool *pgxpool.Pool) *Console { return &Console{t: t, pool: pool} }

// Execute runs a statement that has to succeed.
func (c *Console) Execute(sql string, args ...any) {
	c.t.Helper()
	_, err := c.pool.Exec(context.Background(), sql, args...)
	require.NoError(c.t, err)
}

// Number returns the number that the query answers. It can be called from any
// goroutine, as Text and the ones that wait.
func (c *Console) Number(query string, args ...any) (n int) {
	c.t.Helper()
	assert.NoError(c.t, c.pool.QueryRow(context.Background(), query, args...).Scan(&n), query)
	return n
}

// Text returns the text that the query answers.
func (c *Console) Text(query string, args ...any) (text string) {
	c.t.Helper()
	assert.NoError(c.t, c.pool.QueryRow(context.Background(), query, args...).Scan(&text), query)
	return text
}

// WaitFor returns once the query answers true.
func (c *Console) WaitFor(query string, args ...any) {
	c.t.Helper()
	assert.Eventually(c.t, func() (yes bool) {
		return c.pool.QueryRow(context.Background(), query, args...).Scan(&yes) == nil && yes
	}, 20*time.Second, time.Millisecond, query)
}

// WaitForBlocked returns once so many wait for a lock of the database.
func (c *Console) WaitForBlocked(n int) {
	c.t.Helper()
	c.WaitFor(`SELECT count(*) = $1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`, n)
}

// Lock runs a statement in a transaction that stays open until release. Whoever
// wants what it has locked waits until then.
func (c *Console) Lock(sql string, args ...any) (release func()) {
	c.t.Helper()
	tx, err := c.pool.Begin(c.t.Context())
	require.NoError(c.t, err)
	c.t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	_, err = tx.Exec(c.t.Context(), sql, args...)
	require.NoError(c.t, err)
	return func() {
		c.t.Helper()
		require.NoError(c.t, tx.Commit(c.t.Context()))
	}
}
