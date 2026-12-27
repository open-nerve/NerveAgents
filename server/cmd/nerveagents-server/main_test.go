package main

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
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
