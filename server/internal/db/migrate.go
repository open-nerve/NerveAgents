package db

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"
)

//go:embed migrations/*.sql
var embedded embed.FS

// ErrDatabaseNewer means the database was migrated by a newer version of the
// program, which this one must not run against.
var ErrDatabaseNewer = errors.New("database schema is newer than this program")

// Migrate brings the database up to LatestVersion. Migrations only go forward.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return withProvider(pool, func(p *goose.Provider) error {
		current, err := p.GetDBVersion(ctx)
		if err != nil {
			return fmt.Errorf("read database version: %w", err)
		}
		if latest := LatestVersion(); current > latest {
			return fmt.Errorf("%w: database is at version %d, program at version %d", ErrDatabaseNewer, current, latest)
		}
		if _, err := p.Up(ctx); err != nil {
			return fmt.Errorf("apply migrations: %w", err)
		}
		return nil
	})
}

// CurrentVersion returns the schema version of the database, 0 if it is empty.
func CurrentVersion(ctx context.Context, pool *pgxpool.Pool) (version int64, err error) {
	err = withProvider(pool, func(p *goose.Provider) error {
		version, err = p.GetDBVersion(ctx)
		if err != nil {
			return fmt.Errorf("read database version: %w", err)
		}
		return nil
	})
	return version, err
}

// LatestVersion returns the highest schema version built into the program.
func LatestVersion() int64 {
	// The files are part of the binary, so a bad name is a programming error
	// that every test run would hit.
	names, err := fs.Glob(embedded, "migrations/*.sql")
	if err != nil {
		panic(err)
	}
	var latest int64
	for _, name := range names {
		version, err := goose.NumericComponent(name)
		if err != nil {
			panic(fmt.Sprintf("migration %s: %v", name, err))
		}
		latest = max(latest, version)
	}
	return latest
}

func withProvider(pool *pgxpool.Pool, use func(*goose.Provider) error) (err error) {
	files, err := fs.Sub(embedded, "migrations")
	if err != nil {
		return fmt.Errorf("open embedded migrations: %w", err)
	}
	// Closing this handle leaves the pool open.
	conn := stdlib.OpenDBFromPool(pool)
	defer func() { err = errors.Join(err, conn.Close()) }()

	// Of several servers that start at the same time, one migrates and the others
	// wait for it, for up to five minutes.
	locker, err := lock.NewPostgresSessionLocker(lock.WithLockTimeout(1, 300))
	if err != nil {
		return fmt.Errorf("prepare the lock for migrations: %w", err)
	}
	provider, err := goose.NewProvider(goose.DialectPostgres, conn, files, goose.WithSessionLocker(locker))
	if err != nil {
		return fmt.Errorf("prepare migrations: %w", err)
	}
	return use(provider)
}
