//go:build integration

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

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

func waitUntilListening(t *testing.T, log *testutil.Log) (address string) {
	t.Helper()
	require.Eventually(t, func() bool {
		address = listeningAddress(log.String())
		return address != ""
	}, 30*time.Second, 10*time.Millisecond, "server did not start listening")
	return address
}

func TestRun_Starts_ServesHealth_AndStopsWhenCancelled(t *testing.T) {
	databaseURL, redisURL := testutil.EmptyDB(t), testutil.StartRedis(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	testutil.RestoreLog(t)
	var log testutil.Log
	exited := make(chan int, 1)
	go func() { exited <- run(ctx, serverEnv(databaseURL, redisURL, "127.0.0.1:0"), &log, stopTimeout) }()

	address := waitUntilListening(t, &log)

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
	assert.Equal(t, 1, runServer(t, serverEnv(databaseURL, redisURL, address), &second))
	assertStartupFailure(t, second.String(), "cannot listen for HTTP requests", "NA_LISTEN_ADDR")
	assert.Contains(t, second.String(), "the server ends its work", "it has begun already")

	cancel()
	select {
	case code := <-exited:
		assert.Equal(t, 0, code)
	case <-time.After(30 * time.Second):
		t.Fatal("server did not stop")
	}
}

func TestRun_SignInWithTheInitialPassword_WhichStaysOutOfTheLog(t *testing.T) {
	testutil.RestoreLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	var log testutil.Log
	exited := make(chan int, 1)
	go func() {
		exited <- run(ctx, func(name string) string {
			switch name {
			case "NA_PUBLIC_URL":
				return "http://localhost:8080/nerve"
			case "NA_LOG_LEVEL":
				return "debug"
			}
			return env(name)
		}, &log, stopTimeout)
	}()
	address := waitUntilListening(t, &log)

	login := func(password string) *http.Response {
		r, err := http.NewRequest("POST", "http://"+address+"/nerve/api/login", strings.NewReader(`{"password":"`+password+`"}`))
		require.NoError(t, err)
		r.Header.Set("Origin", "http://localhost:8080")
		res, err := http.DefaultClient.Do(r)
		require.NoError(t, err)
		require.NoError(t, res.Body.Close())
		return res
	}
	assert.Equal(t, http.StatusForbidden, login("wrong-secret").StatusCode)
	res := login("initial-secret")
	require.Equal(t, http.StatusOK, res.StatusCode)
	cookies := res.Cookies()
	require.Len(t, cookies, 2) // of the login, and of the browser

	cancel()
	assert.Equal(t, 0, <-exited)
	for _, secret := range []string{"initial-secret", "wrong-secret", cookies[0].Value, cookies[1].Value} {
		assert.NotContains(t, log.String(), secret)
	}
}

func TestRun_WeakInitialPassword_NamesTheVariableOnly(t *testing.T) {
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	var stderr bytes.Buffer
	code := runServer(t, func(name string) string {
		if name == "NA_INITIAL_PASSWORD" {
			return "tooshort"
		}
		return env(name)
	}, &stderr)

	assert.Equal(t, 1, code)
	assertStartupFailure(t, stderr.String(), "the initial password is too weak", "NA_INITIAL_PASSWORD")
	assert.NotContains(t, stderr.String(), "tooshort")
}

// For example while one container takes over from another.
func TestRun_TwoServersThatStartTogether_BothRun(t *testing.T) {
	testutil.RestoreLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	var logs [2]testutil.Log
	exited := make(chan int, len(logs))
	for i := range logs {
		go func() { exited <- run(ctx, env, &logs[i], stopTimeout) }()
	}
	// Both use the default logger, so either of them may have written it.
	require.Eventually(t, func() bool {
		both := logs[0].String() + logs[1].String()
		return strings.Count(both, `"server listening"`) == 2 || len(exited) > 0
	}, 30*time.Second, 10*time.Millisecond)
	assert.Empty(t, exited, logs[0].String()+logs[1].String())
	cancel()
	for range logs {
		assert.Equal(t, 0, <-exited)
	}
}

func TestRun_RedisUnreachable_SaysWhatHappenedAndWhatToDo(t *testing.T) {
	env := serverEnv(testutil.EmptyDB(t), "redis://127.0.0.1:1/0", "127.0.0.1:0")

	var stderr bytes.Buffer
	code := runServer(t, env, &stderr)

	assert.Equal(t, 1, code)
	assertStartupFailure(t, stderr.String(), "cannot connect to redis", "NA_REDIS_URL")
}

func TestRun_DatabaseNewerThanProgram_TellsToUpgrade(t *testing.T) {
	ctx, databaseURL := context.Background(), testutil.EmptyDB(t)
	pool, err := db.Open(ctx, databaseURL)
	require.NoError(t, err)
	defer pool.Close()
	require.NoError(t, db.Migrate(ctx, pool))
	_, err = pool.Exec(ctx, `INSERT INTO goose_db_version (version_id, is_applied) VALUES ($1, true)`, db.LatestVersion()+1)
	require.NoError(t, err)

	var stderr bytes.Buffer
	code := runServer(t, serverEnv(databaseURL, "redis://127.0.0.1:1/0", "127.0.0.1:0"), &stderr)

	assert.Equal(t, 1, code)
	assertStartupFailure(t, stderr.String(), "the database is newer than this program", "upgrade nerveagents-server")
}

// busyServer runs the whole program with a machine, a page, and a request that waits
// for the machine.
func busyServer(t *testing.T, stopTime time.Duration) (stop func(), exited <-chan int, waiting <-chan *httptest.ResponseRecorder, log *testutil.Log) {
	t.Helper()
	testutil.RestoreLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	log = &testutil.Log{}
	code := make(chan int, 1)
	go func() { code <- run(ctx, env, log, stopTime) }()
	address := waitUntilListening(t, log)

	page := testutil.NewBrowser(t, "http://localhost:8080", func() string { return "http://" + address + "/api" })
	page.SignIn("initial-secret")
	id, credential := page.Enroll("build-box")
	socket := page.Connect()
	edge := testutil.DialEdge(t, "http://"+address+"/api/edge/ws")
	edge.Hello(id, credential)
	assert.Equal(t, protocol.MachineStateOnline, testutil.Pushed[protocol.MachinePush](socket).Machine.Status)
	waiting = page.Sending("POST", "/machines/"+id+"/projects", `{"path":"/a"}`)
	testutil.Expect[*protocol.Command](edge)
	return func() {
		cancel()
		edge.ExpectClosed()
		assert.Equal(t, websocket.StatusGoingAway, socket.ExpectClosed())
	}, code, waiting, log
}

func TestRun_StopsWhileARequestWaitsForAMachine(t *testing.T) {
	stop, exited, waiting, log := busyServer(t, stopTimeout)
	begun := time.Now()
	stop()
	assert.Less(t, time.Since(begun), 4*time.Second, "web sockets do not wait for the requests")
	testutil.RequireError(t, testutil.Receive(t, "the answer", waiting), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	assert.Equal(t, 0, testutil.Receive(t, "the end of the program", exited), log.String())
	assert.Contains(t, log.String(), `"msg":"server stopped"`)
}

func TestRun_DoesNotStopInTime_SaysWhyAndEndsAllTheSame(t *testing.T) {
	stop, exited, waiting, log := busyServer(t, time.Second)
	stop()
	assert.Equal(t, 1, testutil.Receive(t, "the end of the program", exited))
	assert.Contains(t, log.String(), "the requests have not ended")
	// It is cut off now. Whether the answer still gets out is a matter of luck.
	assert.Contains(t, []int{http.StatusGatewayTimeout, testutil.NoAnswer}, testutil.Receive(t, "the answer", waiting).Code)
	testutil.NothingRunning(t, "internal/commands.") // which only a test can wait for
}
