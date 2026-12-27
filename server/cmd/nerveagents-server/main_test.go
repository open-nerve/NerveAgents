package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRun_MissingConfig_Exits1AndNamesVariables(t *testing.T) {
	var stderr bytes.Buffer
	code := run(context.Background(), func(string) string { return "" }, &stderr)
	assert.Equal(t, 1, code)
	assert.Contains(t, stderr.String(), "NA_DATABASE_URL")
	assert.Contains(t, stderr.String(), "NA_PUBLIC_URL")
}

func TestRun_UnreachableDatabase_Exits1WithoutLeakingSecrets(t *testing.T) { // 重点检查 2
	env := map[string]string{
		"NA_PUBLIC_URL":       "http://localhost:8080",
		"NA_DATABASE_URL":     "postgres://na:super-secret-pw@127.0.0.1:1/na?connect_timeout=1",
		"NA_REDIS_URL":        "redis://127.0.0.1:1/0",
		"NA_INITIAL_PASSWORD": "initial-secret",
	}
	var stderr bytes.Buffer
	code := run(context.Background(), func(k string) string { return env[k] }, &stderr)
	assert.Equal(t, 1, code)
	assert.Contains(t, stderr.String(), "connection refused")
	assert.NotContains(t, stderr.String(), "super-secret-pw")
	assert.NotContains(t, stderr.String(), "initial-secret")
}

func TestOpenRedis_ClientLibraryMessagesGoToTheStructuredLog(t *testing.T) {
	var logged bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	_, err := openRedis(context.Background(), "redis://127.0.0.1:1/0")

	require.ErrorContains(t, err, "connection refused")
	assert.Contains(t, logged.String(), `"msg":"redis client"`)
}

func TestOpenRedis_InvalidURL_ErrorHidesPassword(t *testing.T) { // 重点检查 2
	_, err := openRedis(context.Background(), "redis://na:super-secret/pw@127.0.0.1:1/0")
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "super-secret")
}

// Without percent-encoding, the start of such a password is read as the port and
// the user name as the host, and the URL still parses.
func TestOpenRedis_MisreadURL_IsRejectedWithoutQuotingIt(t *testing.T) { // 重点检查 2
	for name, url := range map[string]string{
		"hash in password":          "redis://leaked-user:9973#rest@127.0.0.1:1/0",
		"question mark in password": "redis://leaked-user:9973?client_name=rest@127.0.0.1:1",
		"at sign before hash":       "redis://na:pw@leaked-user:9973#rest@127.0.0.1:1/0",
		"hash and no host":          "redis://leaked-user:9973#rest",
	} {
		t.Run(name, func(t *testing.T) {
			var logged bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewJSONHandler(&logged, nil)))
			t.Cleanup(func() { slog.SetDefault(previous) })

			_, err := openRedis(context.Background(), url)

			require.ErrorContains(t, err, "invalid redis URL")
			for _, secret := range []string{"leaked-user", "9973"} {
				assert.NotContains(t, err.Error(), secret)
				assert.NotContains(t, logged.String(), secret)
			}
		})
	}
}

func TestRun_StartupFailure_SaysWhatHappenedAndWhatToDo(t *testing.T) {
	valid := map[string]string{
		"NA_PUBLIC_URL":       "http://localhost:8080",
		"NA_DATABASE_URL":     "postgres://na:na@127.0.0.1:1/na?connect_timeout=1",
		"NA_REDIS_URL":        "redis://127.0.0.1:1/0",
		"NA_INITIAL_PASSWORD": "initial-secret",
	}
	for name, tc := range map[string]struct {
		env             map[string]string
		problem, remedy string
	}{
		"missing configuration": {map[string]string{}, "invalid configuration", "environment variables"},
		"database unreachable":  {valid, "cannot connect to the database", "NA_DATABASE_URL"},
	} {
		t.Run(name, func(t *testing.T) {
			var stderr bytes.Buffer
			code := run(context.Background(), func(k string) string { return tc.env[k] }, &stderr)
			assert.Equal(t, 1, code)
			assertStartupFailure(t, stderr.String(), tc.problem, tc.remedy)
		})
	}
}

// assertStartupFailure checks the last log line of a server that did not start.
func assertStartupFailure(t *testing.T, log, problem, remedy string) {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(log), "\n")
	var entry struct {
		Level, Msg, Impact, Remedy, Error string
	}
	require.NoError(t, json.Unmarshal([]byte(lines[len(lines)-1]), &entry))
	assert.Equal(t, "ERROR", entry.Level)
	assert.Equal(t, problem, entry.Msg)
	assert.Equal(t, "the server did not start", entry.Impact)
	assert.Contains(t, entry.Remedy, remedy)
	assert.NotEmpty(t, entry.Error)
}

func TestServe_Cancelled_FinishesRequestsInFlight(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	entered, release := make(chan struct{}), make(chan struct{})
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(entered)
		<-release
		_, _ = io.WriteString(w, "done")
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)

	served := make(chan error, 1)
	go func() { served <- serve(ctx, listener, handler) }()

	type reply struct {
		body string
		err  error
	}
	replies := make(chan reply, 1)
	go func() {
		res, err := http.Get("http://" + listener.Addr().String())
		if err != nil {
			replies <- reply{err: err}
			return
		}
		defer func() { _ = res.Body.Close() }()
		body, err := io.ReadAll(res.Body)
		replies <- reply{string(body), err}
	}()

	<-entered
	cancel()
	// Shutting down starts by closing the listener; wait for that, then check
	// that serve is still waiting for the request.
	require.Eventually(t, func() bool {
		conn, err := net.Dial("tcp", listener.Addr().String())
		if err == nil {
			_ = conn.Close()
		}
		return err != nil
	}, 5*time.Second, 10*time.Millisecond)
	select {
	case err := <-served:
		t.Fatalf("serve returned before the request finished: %v", err)
	default:
	}
	close(release)

	got := <-replies
	require.NoError(t, got.err)
	assert.Equal(t, "done", got.body)
	require.NoError(t, <-served)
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

// The HTTP server reports a panic in a handler through its error log. That must
// not be filtered out together with the informational messages.
func TestServe_HandlerPanic_IsLoggedAsErrorAtWarnLevel(t *testing.T) {
	var logged syncBuffer
	previous, output, flags := slog.Default(), log.Writer(), log.Flags()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logged, &slog.HandlerOptions{Level: slog.LevelWarn})))
	t.Cleanup(func() {
		slog.SetDefault(previous)
		// SetDefault also redirects the log package, and restoring the
		// original logger does not undo that.
		log.SetOutput(output)
		log.SetFlags(flags)
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	served := make(chan error, 1)
	go func() {
		served <- serve(ctx, listener, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			panic("handler broke")
		}))
	}()

	// The server logs the panic before it closes the connection, so the record
	// is there once the request has failed.
	res, err := http.Get("http://" + listener.Addr().String())
	if err == nil {
		_ = res.Body.Close()
	}
	require.Error(t, err)

	var entry struct{ Level, Msg string }
	require.NoError(t, json.Unmarshal([]byte(logged.String()), &entry), "log: %q", logged.String())
	assert.Equal(t, "ERROR", entry.Level)
	assert.Contains(t, entry.Msg, "handler broke")

	cancel()
	require.NoError(t, <-served)
}
