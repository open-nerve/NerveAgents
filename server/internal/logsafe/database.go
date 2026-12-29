package logsafe

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"
	"syscall"

	"github.com/jackc/pgx/v5/pgconn"
)

// DatabaseConnection describes a failed connection by its kind only. The
// driver quotes the user and database, even when the server never answered.
func DatabaseConnection(err error) error {
	var (
		pgErr  *pgconn.PgError
		dnsErr *net.DNSError
		errno  syscall.Errno
	)
	switch {
	case errors.Is(err, context.Canceled):
		return fmt.Errorf("connect to database: %w", context.Canceled)
	case errors.Is(err, net.ErrClosed):
		return fmt.Errorf("connect to database: %w", net.ErrClosed)
	case errors.As(err, &pgErr):
		reason := "the server refused the connection"
		switch pgErr.Code {
		case "28P01":
			reason = "password authentication failed, check NA_DATABASE_URL and PGPASSWORD (POSTGRES_PASSWORD in Compose)"
		case "3D000":
			reason = "database does not exist, check the database name in NA_DATABASE_URL"
		}
		return fmt.Errorf("connect to database: %s (SQLSTATE %s)", reason, pgErr.Code)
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

type databaseKey struct{}

// DatabaseLimits keeps a limit per reason while the database is away. Only
// DatabaseConnection supplies the keys, never a request or a driver's message.
type DatabaseLimits struct {
	mu     sync.Mutex
	causes map[string]*Limit
}

// WithDatabaseLimits carries the application's limits for requests that cannot
// connect to the database. Even somebody without a login can cause these.
func WithDatabaseLimits(ctx context.Context, limits *DatabaseLimits) context.Context {
	return context.WithValue(ctx, databaseKey{}, limits)
}

// DatabaseConnected ends the outage as soon as a request gets a connection.
// A successful response to a request that does not use the database cannot do that.
func DatabaseConnected(ctx context.Context) {
	if limits, ok := ctx.Value(databaseKey{}).(*DatabaseLimits); ok {
		limits.mu.Lock()
		limits.causes = nil
		limits.mu.Unlock()
	}
}

// RequestFailure limits connection failures, never other errors such as a
// refused query or a transaction whose outcome is unknown.
func RequestFailure(ctx context.Context, err error) (skipped int, ok bool) {
	var failed *pgconn.ConnectError
	limits, found := ctx.Value(databaseKey{}).(*DatabaseLimits)
	if !found || !errors.As(err, &failed) || errors.Is(err, context.Canceled) {
		return 0, true
	}
	reason := DatabaseConnection(failed).Error()
	limits.mu.Lock()
	defer limits.mu.Unlock()
	if limits.causes == nil {
		limits.causes = make(map[string]*Limit)
	}
	limit := limits.causes[reason]
	if limit == nil {
		limit = new(Limit)
		limits.causes[reason] = limit
	}
	return limit.Allow()
}
