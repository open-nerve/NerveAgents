package main

import (
	"context"
	"fmt"
	"io"
	"strconv"

	"github.com/open-nerve/nerveagents/server/internal/db"
)

// migrateOnly deliberately has no dependency on the regular server settings,
// accounts, Redis or background workers. Never quote the connection settings
// or a database error (which can contain a row) to the caller.
func migrateOnly(ctx context.Context, getenv func(string) string, stderr io.Writer) int {
	fail := func() int {
		_, _ = fmt.Fprintln(stderr, "Cannot migrate the isolated database. Keep the server stopped and check the upgrade step, database identities and versions.")
		return 1
	}
	source, err := strconv.ParseUint(getenv("NA_SOURCE_OID"), 10, 32)
	if err != nil || source == 0 {
		return fail()
	}
	candidate, err := strconv.ParseUint(getenv("NA_CANDIDATE_OID"), 10, 32)
	url := getenv("NA_DATABASE_URL")
	if err != nil || candidate == 0 || candidate == source || url == "" {
		return fail()
	}
	connectCtx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	pool, err := db.Open(connectCtx, url)
	if err != nil {
		return fail()
	}
	defer pool.Close()

	// Pin the checked database while goose works. PostgreSQL will refuse
	// to rename or replace a database that still has a connection.
	if pool.Config().MaxConns < 2 {
		return fail()
	}
	guard, err := pool.Acquire(connectCtx)
	if err != nil {
		return fail()
	}
	defer guard.Release()
	var ok bool
	err = guard.QueryRow(ctx, `SELECT EXISTS (
		SELECT FROM pg_database d JOIN pg_database s ON s.datname=replace(d.datname,'na_upgrade_','na_source_')
		WHERE d.datname = current_database() AND d.datname ~ '^na_upgrade_[0-9a-f]{32}$'
			AND d.oid=$1 AND s.oid=$2 AND NOT s.datallowconn
			AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE datid=s.oid AND backend_type='client backend')
			AND d.datdba=current_user::regrole AND s.datdba=d.datdba AND current_schema()='public'
			AND (SELECT value FROM public.schema_info WHERE key='product')='nerveagents'
			AND (SELECT bool_and(is_applied) AND array_agg(version_id ORDER BY id) IN
				(ARRAY[0,1,2]::bigint[], ARRAY[0,1,2,3]::bigint[]) FROM public.goose_db_version)
	)`, uint32(candidate), uint32(source)).Scan(&ok)
	if err != nil || !ok {
		return fail()
	}
	if err := db.Migrate(ctx, pool); err != nil {
		return fail()
	}
	return 0
}
