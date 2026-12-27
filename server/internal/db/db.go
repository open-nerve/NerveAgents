// Package db connects to PostgreSQL and keeps its schema up to date.
package db

import (
	"context"
	"errors"
	"fmt"
	"net"
	"syscall"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Open returns a pool for the database at url, after checking that the database
// answers. Its errors never quote url or the driver's messages: with a password
// that is not percent-encoded, the driver reads parts of it as a host or
// database name and repeats them.
func Open(ctx context.Context, url string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, errors.New("invalid database URL: check its format, and percent-encode special characters in the password")
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, connectError(err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, connectError(err)
	}
	return pool, nil
}

// connectError describes err by its kind only.
func connectError(err error) error {
	var (
		pgErr  *pgconn.PgError
		dnsErr *net.DNSError
		errno  syscall.Errno
	)
	switch {
	case errors.Is(err, context.Canceled):
		return fmt.Errorf("connect to database: %w", context.Canceled)
	case errors.As(err, &pgErr):
		return fmt.Errorf("connect to database: the server refused the connection (SQLSTATE %s)", pgErr.Code)
	case errors.As(err, &dnsErr):
		return errors.New("connect to database: cannot resolve the host name")
	case errors.As(err, &errno):
		return fmt.Errorf("connect to database: %w", errno)
	case pgconn.Timeout(err) || errors.Is(err, context.DeadlineExceeded):
		return fmt.Errorf("connect to database: %w", context.DeadlineExceeded)
	default:
		return errors.New("connect to database: failed; check the host, port and TLS settings")
	}
}
