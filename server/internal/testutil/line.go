//go:build integration

package testutil

import (
	"bytes"
	"context"
	"net"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

// Line is all connections of a program with somebody else, such as its database. It can be
// cut: then all of them end at once, and there are no new ones until Repair. That is what
// the operating system does when the program is killed, too: what was sent still arrives,
// and nothing comes after it. The zero value is a line that works.
type Line struct {
	mu       sync.Mutex
	conns    map[*LineConn]struct{}
	cut      bool
	held     bool
	refused  int
	atCommit func(*LineConn) // or nil
}

// Through has a new connection go over the line. It is for the results of a dialer, or of a
// listener.
func (l *Line) Through(conn net.Conn, err error) (net.Conn, error) {
	if err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cut {
		_ = conn.Close()
		return nil, net.ErrClosed
	}
	if l.conns == nil {
		l.conns = map[*LineConn]struct{}{}
	}
	c := &LineConn{Conn: conn, line: l}
	l.conns[c] = struct{}{}
	return c, nil
}

// Cut spares one connection, on which something may still be on its way, or none if that is
// nil.
func (l *Line) Cut(spared *LineConn) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cut = true
	for c := range l.conns {
		if c != spared {
			_ = c.Conn.Close()
			delete(l.conns, c)
		}
	}
}

// Repair lets connections through again.
func (l *Line) Repair() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cut = false
}

// Hold has the other side fall silent, like a program that is frozen: connections can be
// opened, and nothing that is sent gets an answer. That is so until Release.
func (l *Line) Hold() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.held = true
}

// Release has the other side go on, with what was sent meanwhile on the connections that
// are still open.
func (l *Line) Release() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.held = false
	for c := range l.conns {
		_, _ = c.Conn.Write(c.waiting) // if it fails, so does the next read
		c.waiting = nil
	}
}

// Carry has all connections of a pool with this configuration go over the line.
func (l *Line) Carry(cfg *pgxpool.Config) {
	// The driver also dials to cancel what a broken connection was busy with. Only this is
	// called for the connections of the pool alone.
	cfg.BeforeConnect = func(context.Context, *pgx.ConnConfig) error { return l.refuse() }
	dial := cfg.ConnConfig.DialFunc
	cfg.ConnConfig.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return l.Through(dial(ctx, network, addr))
	}
}

// Pool returns a pool like the given one with so many connections, all of them over this
// line. It is closed when the test ends.
func (l *Line) Pool(t *testing.T, like *pgxpool.Pool, conns int32) *pgxpool.Pool {
	t.Helper()
	cfg := like.Config()
	cfg.MaxConns = conns
	l.Carry(cfg)
	over, err := pgxpool.NewWithConfig(t.Context(), cfg)
	require.NoError(t, err)
	t.Cleanup(over.Close)
	return over
}

func (l *Line) refuse() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.cut {
		return nil
	}
	l.refused++
	return net.ErrClosed
}

// Refused returns how often a pool has tried in vain to connect.
func (l *Line) Refused() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.refused
}

// AtCommit has fn called once, just before the next commit is sent to the database.
func (l *Line) AtCommit(fn func(*LineConn)) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.atCommit = fn
}

// BreakAtCommit has the connection break at the next commit, before that has got to the
// database, or only when the answer is on its way back. With stays, the line is cut too.
func (l *Line) BreakAtCommit(carriedOut, stays bool) {
	l.AtCommit(func(c *LineConn) {
		if stays {
			l.Cut(c)
		}
		if carriedOut {
			c.LoseAnswer()
		} else {
			_ = c.Close()
		}
	})
}

// LineConn is a connection over a Line.
type LineConn struct {
	net.Conn
	line    *Line
	deaf    atomic.Bool
	waiting []byte // what was sent while the line was held, guarded by its mutex
}

// LoseAnswer has the connection break when the next answer comes, which is lost.
func (c *LineConn) LoseAnswer() { c.deaf.Store(true) }

// Write is that of net.Conn.
func (c *LineConn) Write(b []byte) (int, error) {
	if bytes.Contains(b, []byte("commit\x00")) {
		c.line.mu.Lock()
		fn := c.line.atCommit
		c.line.atCommit = nil
		c.line.mu.Unlock()
		if fn != nil {
			fn(c)
		}
	}
	c.line.mu.Lock()
	held := c.line.held
	if held {
		c.waiting = append(c.waiting, b...)
	}
	c.line.mu.Unlock()
	if held {
		return len(b), nil
	}
	return c.Conn.Write(b)
}

// Read is that of net.Conn.
func (c *LineConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if err == nil && c.deaf.Load() {
		_ = c.Close()
		return 0, net.ErrClosed
	}
	return n, err
}

// Close can be called more than once.
func (c *LineConn) Close() error {
	c.line.mu.Lock()
	defer c.line.mu.Unlock()
	if _, open := c.line.conns[c]; !open {
		return nil
	}
	delete(c.line.conns, c)
	return c.Conn.Close()
}
