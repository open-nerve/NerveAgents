//go:build integration

package db_test

import (
	"context"
	"crypto/rand"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func count(t *testing.T, pool *pgxpool.Pool, table string) (rows int) {
	t.Helper()
	require.NoError(t, pool.QueryRow(context.Background(), "SELECT count(*) FROM "+table).Scan(&rows))
	return rows
}

// The statements below take the ids that are not under test from the names of
// the rows above them: machine "m", project "m-p", session "m-s".

func insertMachine(t *testing.T, pool *pgxpool.Pool, machine string) {
	t.Helper()
	mustExec(t, pool, `INSERT INTO machine (id, name, credential_hash, created_at) VALUES ($1, 'name', '', now())`, machine)
	mustExec(t, pool, `INSERT INTO project (id, machine_id, path, name, created_at) VALUES ($1 || '-p', $1, '/p', 'p', now())`, machine)
	mustExec(t, pool, `INSERT INTO session (id, project_id, agent, chosen_options, created_at, updated_at)
		VALUES ($1 || '-s', $1 || '-p', 'codex', '{}', now(), now())`, machine)
}

const (
	insertTurn     = `INSERT INTO turn (id, session_id, number, status, started_at, ended_at) VALUES ($1, 'm-s', $2, 'running', now(), $3)`
	insertRecord   = `INSERT INTO record (session_id, turn_id, seq, native_id, kind, body, body_size, at) VALUES ('m-s', $1, $2, $3, $4, '{}', 2, now())`
	insertApproval = `INSERT INTO approval (record_id, session_id, turn_id, approval_id, status) SELECT max(id), 'm-s', 't1', $1, 'pending' FROM record`
	insertProject  = `INSERT INTO project (id, machine_id, path, name, created_at) VALUES ($1, 'm', $2, 'p', now())`
)

func exec(pool *pgxpool.Pool, sql string, args ...any) error {
	_, err := pool.Exec(context.Background(), sql, args...)
	return err
}

func mustExec(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	require.NoError(t, exec(pool, sql, args...))
}

// assertViolates checks which rule of the schema refused a row.
func assertViolates(t *testing.T, err error, constraint string) {
	t.Helper()
	var refused *pgconn.PgError
	if assert.ErrorAs(t, err, &refused) {
		assert.Equal(t, constraint, refused.ConstraintName)
	}
}

// longText returns 5,000 bytes that PostgreSQL cannot compress to a size that
// would fit into an index.
func longText() string {
	var text strings.Builder
	for text.Len() < 5000 {
		text.WriteString(rand.Text())
	}
	return text.String()[:5000]
}

func TestSchema_SeqIsUniqueInASession_UnlessItIsNull(t *testing.T) {
	pool := testutil.NewDB(t)
	insertMachine(t, pool, "m")
	mustExec(t, pool, insertTurn, "t1", 1, nil)

	mustExec(t, pool, insertRecord, "t1", 1, nil, "notice")
	assertViolates(t, exec(pool, insertRecord, "t1", 1, nil, "notice"), "record_session_id_seq_key")
	mustExec(t, pool, insertRecord, "t1", 2, nil, "notice")

	mustExec(t, pool, insertRecord, "t1", nil, nil, "user_message")
	mustExec(t, pool, insertRecord, "t1", nil, nil, "user_message")
	assert.Equal(t, 4, count(t, pool, "record"))
}

// An entry of an index holds about 2,700 bytes at most.
func TestSchema_TextsOfAnyLengthAreUnique(t *testing.T) {
	pool := testutil.NewDB(t)
	insertMachine(t, pool, "m")
	mustExec(t, pool, insertTurn, "t1", 1, nil)

	long := longText()
	for i, nativeID := range []string{"short", long, long + "x"} {
		mustExec(t, pool, insertRecord, "t1", 2*i, nativeID, "agent_message")
		assertViolates(t, exec(pool, insertRecord, "t1", 2*i+1, nativeID, "agent_message"), "record_native")
	}
	mustExec(t, pool, insertRecord, "t1", 100, nil, "approval_requested")
	mustExec(t, pool, insertApproval, long)
	mustExec(t, pool, insertRecord, "t1", 101, nil, "approval_requested")
	assertViolates(t, exec(pool, insertApproval, long), "approval_in_session")

	mustExec(t, pool, insertProject, "p1", "/"+long)
	assertViolates(t, exec(pool, insertProject, "p2", "/"+long), "project_path")
}

func TestSchema_OneUnfinishedTurnPerSession(t *testing.T) {
	pool := testutil.NewDB(t)
	insertMachine(t, pool, "m")
	mustExec(t, pool, insertTurn, "t1", 1, nil)
	assertViolates(t, exec(pool, insertTurn, "t2", 2, nil), "turn_active")

	mustExec(t, pool, `UPDATE turn SET status = 'completed', ended_at = now()`)
	mustExec(t, pool, insertTurn, "t2", 2, nil)
}

func TestSchema_OneTurnEndPerTurn(t *testing.T) {
	pool := testutil.NewDB(t)
	insertMachine(t, pool, "m")
	mustExec(t, pool, insertTurn, "t1", 1, "2026-01-01T00:00:00Z")
	mustExec(t, pool, insertTurn, "t2", 2, nil)

	mustExec(t, pool, insertRecord, "t1", 1, nil, "turn_end")
	assertViolates(t, exec(pool, insertRecord, "t1", 2, nil, "turn_end"), "record_turn_end")
	mustExec(t, pool, insertRecord, "t2", 3, nil, "turn_end")
	mustExec(t, pool, insertRecord, "t1", 4, nil, "notice")
}

func TestSchema_RemovingAMachine_RemovesAllThatBelongsToIt(t *testing.T) {
	pool := testutil.NewDB(t)
	tables := []string{"machine", "project", "session", "turn", "record", "approval", "command", "session_tombstone", "idempotency_key"}
	insertMachine(t, pool, "m")
	mustExec(t, pool, insertTurn, "t1", 1, nil)
	mustExec(t, pool, insertRecord, "t1", 1, nil, "approval_requested")
	mustExec(t, pool, insertApproval, "a1")
	mustExec(t, pool, `INSERT INTO command (id, machine_id, session_id, kind, params, status, created_at, deadline_at) VALUES
		('c1', 'm', 'm-s', 'cancel', '{}', 'pending', now(), now()),
		('c2', 'm', NULL, 'check_dir', '{}', 'pending', now(), now())`)
	mustExec(t, pool, `INSERT INTO session_tombstone (session_id, machine_id, created_at) VALUES ('gone', 'm', now())`)
	mustExec(t, pool, `INSERT INTO idempotency_key (key, request_hash, created_at, session_id) VALUES ('k', '', now(), 'm-s')`)
	for _, table := range tables {
		require.NotZero(t, count(t, pool, table), table)
	}
	insertMachine(t, pool, "other")

	mustExec(t, pool, `DELETE FROM machine WHERE id = 'm'`)

	for _, table := range tables {
		want := 0
		if table == "machine" || table == "project" || table == "session" {
			want = 1 // of the other machine
		}
		assert.Equal(t, want, count(t, pool, table), table)
	}
}
