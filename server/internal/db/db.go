// Package db connects to PostgreSQL and keeps its schema up to date.
package db

import (
	"context"
	"errors"
	"fmt"
	"net"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// maxConns is the size of a pool whose URL does not say pool_max_conns. Deleting a
// long history has a connection for minutes, and the default of the driver is the
// number of processors, or 4.
const maxConns = 20

// connectTimeout is how long an attempt to connect may take if the URL does not say
// connect_timeout. With the 2 minutes of the driver, a database that was frozen for a
// moment would be missed for much longer: each attempt takes one of the connections that
// the pool can have.
const connectTimeout = 5 * time.Second

// Open returns a pool for the database at url, after checking that the database
// answers. Its errors never quote url or the driver's messages: with a password
// that is not percent-encoded, the driver reads parts of it as a host or
// database name and repeats them.
func Open(ctx context.Context, url string) (*pgxpool.Pool, error) {
	cfg, err := poolConfig(url)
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

// poolConfig is pgxpool.ParseConfig with other defaults for the number of connections and
// for the time that it takes to connect.
func poolConfig(url string) (*pgxpool.Config, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	// cfg does not tell whether the number is from the URL.
	plain, err := pgx.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	if _, given := plain.RuntimeParams["pool_max_conns"]; !given {
		cfg.MaxConns = maxConns
	}
	if cfg.ConnConfig.ConnectTimeout == 0 {
		cfg.ConnConfig.ConnectTimeout = connectTimeout
	}
	return cfg, nil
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
