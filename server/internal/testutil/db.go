//go:build integration

package testutil

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"

	"github.com/open-nerve/nerveagents/server/internal/db"
)

const (
	templateDatabase = "migrated_template"
	emptyDatabase    = "template1" // what PostgreSQL itself copies by default

	closeTimeout = 10 * time.Second
)

// All tests of a process share one PostgreSQL, as starting one takes seconds.
// Each test gets a database of its own in it.
var (
	sharedPostgres    = sync.OnceValues(startPostgres) // starts when the first test needs it
	postgresContainer *postgres.PostgresContainer
	databases         atomic.Int64 // number of databases created, for their names
	stopsContainer    bool         // Main is in charge
)

// Main runs the tests of a package that uses NewDB, EmptyDB or SharedRedis, then
// removes the containers of the databases. It returns the exit code:
//
//	func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }
func Main(m *testing.M) int {
	stopsContainer = true
	code := m.Run()
	if postgresContainer != nil {
		if err := testcontainers.TerminateContainer(postgresContainer); err != nil {
			fmt.Fprintln(os.Stderr, "remove the postgres container:", err)
			code = 1
		}
	}
	if redisContainer != nil {
		if err := testcontainers.TerminateContainer(redisContainer); err != nil {
			fmt.Fprintln(os.Stderr, "remove the redis container:", err)
			code = 1
		}
	}
	return code
}

// NewDB returns a new database with the latest schema. It is dropped when the
// test ends.
func NewDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool, err := db.Open(context.Background(), copyDatabase(t, templateDatabase))
	if err != nil {
		t.Fatalf("open the test database: %v", err)
	}
	t.Cleanup(func() {
		closed := make(chan struct{})
		go func() { pool.Close(); close(closed) }()
		select {
		case <-closed:
		case <-time.After(closeTimeout):
			t.Errorf("a connection of the test database is still in use %v after the test", closeTimeout)
		}
	})
	return pool
}

// EmptyDB returns the URL of a new database without any tables, for tests of
// what happens before the schema is there. It is dropped when the test ends.
func EmptyDB(t *testing.T) string {
	t.Helper()
	return copyDatabase(t, emptyDatabase)
}

func copyDatabase(t *testing.T, template string) string {
	t.Helper()
	if !stopsContainer {
		t.Fatal("tests that use a database need a TestMain that calls testutil.Main")
	}
	server, err := sharedPostgres()
	if err != nil {
		t.Fatalf("start postgres: %v", err)
	}
	name := fmt.Sprintf("test_%d", databases.Add(1))
	if err := execute(server, "CREATE DATABASE "+name+" TEMPLATE "+template); err != nil {
		t.Fatalf("create the test database: %v", err)
	}
	t.Cleanup(func() {
		if err := execute(server, "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
			t.Errorf("drop the test database: %v", err)
		}
	})
	return databaseURL(server, name)
}

// startPostgres returns the URL of the server's own database, after preparing
// the template that NewDB copies.
func startPostgres() (*url.URL, error) {
	ctx := context.Background()
	var err error
	if postgresContainer, err = postgres.Run(ctx, "postgres:18", postgres.BasicWaitStrategies()); err != nil {
		return nil, err
	}
	text, err := postgresContainer.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		return nil, err
	}
	server, err := url.Parse(text)
	if err != nil {
		return nil, err
	}
	if err := execute(server, "CREATE DATABASE "+templateDatabase); err != nil {
		return nil, err
	}
	pool, err := db.Open(ctx, databaseURL(server, templateDatabase))
	if err != nil {
		return nil, err
	}
	defer pool.Close() // PostgreSQL only copies a database that nobody uses
	return server, db.Migrate(ctx, pool)
}

func databaseURL(server *url.URL, name string) string {
	other := *server
	other.Path = "/" + name
	return other.String()
}

func execute(server *url.URL, sql string) error {
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, server.String())
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close(ctx) }()
	_, err = conn.Exec(ctx, sql)
	return err
}
