//go:build integration

package store_test

import (
	"bytes"
	"context"
	"net"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// commitBreaks is what becomes of the next commit: the connection breaks before it has
// got to the database, or when the answer is on its way back.
type commitBreaks int32

const (
	never commitBreaks = iota
	beforeIt
	afterIt
)

type breakingCommit struct {
	net.Conn
	next *atomic.Int32
	deaf atomic.Bool
}

func (c *breakingCommit) Write(b []byte) (int, error) {
	if bytes.Contains(b, []byte("commit\x00")) {
		switch commitBreaks(c.next.Swap(int32(never))) {
		case beforeIt:
			_ = c.Close()
		case afterIt:
			c.deaf.Store(true)
		}
	}
	return c.Conn.Write(b)
}

func (c *breakingCommit) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if err == nil && c.deaf.Load() {
		_ = c.Close()
		return 0, net.ErrClosed
	}
	return n, err
}

func TestInSession_TheConnectionBreaksDuringTheCommit_WhatHasHappenedCounts(t *testing.T) {
	pool := testutil.NewDB(t)
	newSessions(t, pool, "s")
	var next atomic.Int32
	cfg := pool.Config()
	cfg.MaxConns = 1
	dial := cfg.ConnConfig.DialFunc
	cfg.ConnConfig.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return &breakingCommit{Conn: conn, next: &next}, nil
	}
	breaking, err := pgxpool.NewWithConfig(t.Context(), cfg)
	require.NoError(t, err)
	defer breaking.Close()
	var published messages
	st := store.New(breaking, publisherFunc(published.add))
	write := func(to string, breaks commitBreaks) error {
		next.Store(int32(breaks))
		return st.InSession(testContext(t), "s", func(tx *store.Tx, _ dbgen.Session) error {
			tx.Publish(push.Event{Message: "event " + to})
			tx.AfterCommit(func() { published.add("after commit " + to) })
			return setTitle(t.Context(), tx, "s", to)
		})
	}

	require.NoError(t, write("carried out", afterIt), "the database has carried it out")
	assert.Equal(t, "carried out", title(t, dbgen.New(pool), "s"))
	assert.Equal(t, []any{"event carried out", "after commit carried out"}, published.list)

	published.list = nil
	assert.Error(t, write("lost", beforeIt))
	assert.Equal(t, "carried out", title(t, dbgen.New(pool), "s"))
	assert.Empty(t, published.list)
	require.NoError(t, write("again", never))
	assert.Equal(t, "again", title(t, dbgen.New(pool), "s"))

	next.Store(int32(afterIt))
	assert.Error(t, st.Tx(testContext(t), func(*store.Tx) error { return nil }), "nothing was changed, so there is nothing to find out")
}
