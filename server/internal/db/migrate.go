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

// ErrUpgradeRequired prevents a normal startup from modifying an old deployment.
var ErrUpgradeRequired = errors.New("an isolated database upgrade is required")

// Initialize may install into a fresh database. Upgrading an existing one is
// reserved for migrate-only after it has verified both database identities.
func Initialize(ctx context.Context, pool *pgxpool.Pool) error {
	var reserved, versioned, hasData bool
	// Goose resolves unqualified names against search_path. Even its version
	// lookup can create a table, so check the active schema first.
	err := pool.QueryRow(ctx, `SELECT current_database() ~ '^na_(source|upgrade)_[0-9a-f]{32}$'
			OR current_schema() IS DISTINCT FROM 'public'
			OR to_regclass('goose_db_version') IS DISTINCT FROM to_regclass('public.goose_db_version'),
		to_regclass('public.goose_db_version') IS NOT NULL,
		EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
			AND relkind='r' AND relname<>'goose_db_version')`).Scan(&reserved, &versioned, &hasData)
	if err != nil {
		return err
	}
	if reserved || (!versioned && hasData) {
		return ErrUpgradeRequired
	}
	if !versioned {
		return Migrate(ctx, pool)
	}
	// A second server may have seen the intermediate schema during a
	// concurrent installation. Wait for the installer's goose session lock.
	if _, err := pool.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", int64(lock.DefaultLockID)); err != nil {
		return err
	}
	v, err := CurrentVersion(ctx, pool)
	if err != nil {
		return err
	}
	if (v > 0 || hasData) && v < LatestVersion() {
		fresh, err := interruptedInstall(ctx, pool, v)
		if err != nil {
			return err
		}
		if !fresh {
			return ErrUpgradeRequired
		}
	}
	return Migrate(ctx, pool)
}

// Goose commits each file separately. A fresh install can stop between files
// before an account exists. Never infer "fresh" from an absent account alone.
func interruptedInstall(ctx context.Context, pool *pgxpool.Pool, v int64) (bool, error) {
	check := `SELECT EXISTS (SELECT FROM public.schema_info WHERE key='product' AND value='nerveagents')
		AND (SELECT bool_and(is_applied) AND array_agg(version_id ORDER BY id)=ARRAY(SELECT generate_series(0,$1::bigint))
			FROM public.goose_db_version)`
	switch v {
	case 1:
		check += ` AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
			AND relkind='r' AND relname NOT IN ('schema_info','goose_db_version'))`
	case 2:
		check += ` AND NOT EXISTS (SELECT FROM public.account)
			AND NOT EXISTS (SELECT FROM public.web_session)
			AND NOT EXISTS (SELECT FROM public.enroll_code)
			AND NOT EXISTS (SELECT FROM public.machine)
			AND NOT EXISTS (SELECT FROM public.project)
			AND NOT EXISTS (SELECT FROM public.session)
			AND NOT EXISTS (SELECT FROM public.turn)
			AND NOT EXISTS (SELECT FROM public.record)
			AND NOT EXISTS (SELECT FROM public.approval)
			AND NOT EXISTS (SELECT FROM public.command)
			AND NOT EXISTS (SELECT FROM public.idempotency_key)
			AND NOT EXISTS (SELECT FROM public.session_tombstone)`
	default:
		return false, nil
	}
	var ok bool
	err := pool.QueryRow(ctx, check, v).Scan(&ok)
	return ok, err
}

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
