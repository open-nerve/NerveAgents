//go:build integration

package testutil

import (
	"bytes"
	"context"
	"errors"
	"net"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

// DatabaseLine is the way from a server to its database. It can break during a commit, and
// stay broken.
type DatabaseLine struct {
	mu      sync.Mutex
	conns   map[*lineConn]struct{}
	breaks  bool // at the next commit
	reaches bool // which the database still gets, only its answer is lost
	stays   bool // broken, until Repair
	broken  bool
	refused int
}

var errLineBroken = errors.New("the database cannot be reached")

// Pool returns a pool like the given one with so many connections, all of them over this
// line. It is closed when the test ends.
func (l *DatabaseLine) Pool(t *testing.T, like *pgxpool.Pool, conns int32) *pgxpool.Pool {
	t.Helper()
	cfg := like.Config()
	cfg.MaxConns = conns
	// The driver also dials to cancel what a broken connection was busy with. Only this is
	// called for the connections of the pool alone.
	cfg.BeforeConnect = func(context.Context, *pgx.ConnConfig) error { return l.refuse() }
	dial := cfg.ConnConfig.DialFunc
	cfg.ConnConfig.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return l.add(conn)
	}
	over, err := pgxpool.NewWithConfig(t.Context(), cfg)
	require.NoError(t, err)
	t.Cleanup(over.Close)
	return over
}

// BreakAtCommit has the connection break at the next commit, before that has got to the
// database, or only when the answer is on its way back. With stays, all other connections
// break too, and there are no new ones until Repair.
func (l *DatabaseLine) BreakAtCommit(carriedOut, stays bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.breaks, l.reaches, l.stays = true, carriedOut, stays
}

// Repair lets connections through again.
func (l *DatabaseLine) Repair() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.broken = false
}

// Refused returns how often a pool has tried in vain to connect.
func (l *DatabaseLine) Refused() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.refused
}

func (l *DatabaseLine) refuse() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.broken {
		return nil
	}
	l.refused++
	return errLineBroken
}

func (l *DatabaseLine) add(conn net.Conn) (net.Conn, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.broken {
		_ = conn.Close()
		return nil, errLineBroken
	}
	if l.conns == nil {
		l.conns = map[*lineConn]struct{}{}
	}
	c := &lineConn{Conn: conn, line: l}
	l.conns[c] = struct{}{}
	return c, nil
}

// commit is called before c sends one. It reports whether the answer is to be lost.
func (l *DatabaseLine) commit(c *lineConn) (deaf bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.breaks {
		return false
	}
	l.breaks, l.broken = false, l.stays
	for other := range l.conns {
		if other == c && !l.reaches || other != c && l.stays {
			_ = other.Conn.Close()
		}
	}
	return l.reaches
}

type lineConn struct {
	net.Conn
	line *DatabaseLine
	deaf bool // only for the goroutine that writes and then reads
}

func (c *lineConn) Write(b []byte) (int, error) {
	if bytes.Contains(b, []byte("commit\x00")) {
		c.deaf = c.line.commit(c)
	}
	return c.Conn.Write(b)
}

func (c *lineConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if err == nil && c.deaf {
		_ = c.Conn.Close()
		return 0, net.ErrClosed
	}
	return n, err
}

func (c *lineConn) Close() error {
	c.line.mu.Lock()
	defer c.line.mu.Unlock()
	delete(c.line.conns, c)
	return c.Conn.Close()
}
