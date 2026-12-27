//go:build integration

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func serverEnv(databaseURL, redisURL, listenAddr string) func(string) string {
	env := map[string]string{
		"NA_PUBLIC_URL":       "http://localhost:8080",
		"NA_LISTEN_ADDR":      listenAddr,
		"NA_DATABASE_URL":     databaseURL,
		"NA_REDIS_URL":        redisURL,
		"NA_INITIAL_PASSWORD": "initial-secret",
	}
	return func(k string) string { return env[k] }
}

// syncBuffer collects the log of a server while the test reads it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// listeningAddress returns the address the server logged, or "" if none yet.
func listeningAddress(log string) string {
	for line := range strings.Lines(log) {
		var entry struct{ Msg, Address string }
		if json.Unmarshal([]byte(line), &entry) == nil && entry.Msg == "server listening" {
			return entry.Address
		}
	}
	return ""
}

func TestRun_Starts_ServesHealth_AndStopsWhenCancelled(t *testing.T) {
	databaseURL, redisURL := testutil.StartPostgres(t), testutil.StartRedis(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var log syncBuffer
	exited := make(chan int, 1)
	go func() { exited <- run(ctx, serverEnv(databaseURL, redisURL, "127.0.0.1:0"), &log) }()

	var address string
	require.Eventually(t, func() bool {
		address = listeningAddress(log.String())
		return address != ""
	}, 30*time.Second, 10*time.Millisecond, "server did not start listening")

	res, err := http.Get("http://" + address + "/healthz")
	require.NoError(t, err)
	body, err := io.ReadAll(res.Body)
	require.NoError(t, res.Body.Close())
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, res.StatusCode)
	assert.JSONEq(t, `{"status":"ok","version":"dev","components":{"database":"ok","redis":"ok"}}`, string(body))

	pool, err := db.Open(context.Background(), databaseURL)
	require.NoError(t, err)
	defer pool.Close()
	version, err := db.CurrentVersion(context.Background(), pool)
	require.NoError(t, err)
	assert.Equal(t, db.LatestVersion(), version)

	// A second server on the same address cannot start.
	var second bytes.Buffer
	assert.Equal(t, 1, run(context.Background(), serverEnv(databaseURL, redisURL, address), &second))
	assertStartupFailure(t, second.String(), "cannot listen for HTTP requests", "NA_LISTEN_ADDR")

	cancel()
	select {
	case code := <-exited:
		assert.Equal(t, 0, code)
	case <-time.After(30 * time.Second):
		t.Fatal("server did not stop")
	}
}

func TestRun_RedisUnreachable_SaysWhatHappenedAndWhatToDo(t *testing.T) {
	env := serverEnv(testutil.StartPostgres(t), "redis://127.0.0.1:1/0", "127.0.0.1:0")

	var stderr bytes.Buffer
	code := run(context.Background(), env, &stderr)

	assert.Equal(t, 1, code)
	assertStartupFailure(t, stderr.String(), "cannot connect to redis", "NA_REDIS_URL")
}

func TestRun_DatabaseNewerThanProgram_TellsToUpgrade(t *testing.T) {
	ctx, databaseURL := context.Background(), testutil.StartPostgres(t)
	pool, err := db.Open(ctx, databaseURL)
	require.NoError(t, err)
	defer pool.Close()
	require.NoError(t, db.Migrate(ctx, pool))
	_, err = pool.Exec(ctx, `INSERT INTO goose_db_version (version_id, is_applied) VALUES ($1, true)`, db.LatestVersion()+1)
	require.NoError(t, err)

	var stderr bytes.Buffer
	code := run(ctx, serverEnv(databaseURL, "redis://127.0.0.1:1/0", "127.0.0.1:0"), &stderr)

	assert.Equal(t, 1, code)
	assertStartupFailure(t, stderr.String(), "数据库的版本比程序新，请升级程序", "upgrade nerveagents-server")
}
