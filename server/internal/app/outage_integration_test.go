//go:build integration

package app

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// A real pgx error with no network traffic. The driver repeats these settings
// even for a failure before a connection was made.
func failedConnection(t *testing.T, failure error) (string, error) {
	t.Helper()
	marker := rand.Text()
	cfg, err := pgx.ParseConfig("postgres://127.0.0.1/" + marker + "?sslmode=disable")
	require.NoError(t, err)
	cfg.User = marker
	cfg.DialFunc = func(context.Context, string, string) (net.Conn, error) {
		return nil, failure
	}
	_, err = pgx.ConnectConfig(t.Context(), cfg)
	require.ErrorIs(t, err, failure)
	require.True(t, strings.Contains(err.Error(), marker))
	return marker, fmt.Errorf("read account: %w", err)
}

func TestRequests_DatabaseDown_OnlyRepeatedFailuresAreLimited(t *testing.T) {
	marker, refused := failedConnection(t, syscall.ECONNREFUSED)
	closedMarker, closed := failedConnection(t, net.ErrClosed)
	_, canceled := failedConnection(t, context.Canceled)
	_, timeout := failedConnection(t, syscall.ETIMEDOUT)
	logged := testutil.CaptureLog(t)
	synctest.Test(t, func(t *testing.T) {
		a := &App{requests: newRequests(), stopped: t.Context()}
		var failure error
		h := a.track(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if errors.Is(failure, context.Canceled) {
				ctx, cancel := context.WithCancel(r.Context())
				cancel()
				r = r.WithContext(ctx)
			}
			httpx.WriteError(w, r, failure)
		}))
		fail := func(err error) {
			t.Helper()
			failure = err
			requireError(t, send(h, "GET", "/", ""), http.StatusInternalServerError, protocol.ErrorCodeInternal)
		}
		fail(canceled)
		fail(canceled)
		for range 300 {
			fail(refused)
		}
		fail(timeout)
		fail(timeout)
		fail(closed)
		fail(errors.New("disk full"))
		fail(&pgconn.PgError{Code: "22P02", Message: marker})
		fail(refused)
		time.Sleep(time.Second)
		fail(refused)
	})
	assert.False(t, strings.Contains(logged.String(), marker), "a value reached the log")
	assert.False(t, strings.Contains(logged.String(), closedMarker), "a value reached the log")
	lines := logged.Lines(t, "a request failed")
	require.Equal(t, 8, len(lines))
	assert.Equal(t, "DEBUG", lines[0]["level"])
	assert.Equal(t, "DEBUG", lines[1]["level"])
	assert.Contains(t, lines[2]["error"], "connection refused")
	assert.Contains(t, lines[3]["error"], "timed out")
	assert.Equal(t, "read account: connect to database: "+net.ErrClosed.Error(), lines[4]["error"])
	assert.Contains(t, lines[5]["error"], "disk full")
	assert.Contains(t, lines[6]["error"], "22P02")
	assert.EqualValues(t, 300, lines[7]["not_logged"])
}

func TestRequests_DatabaseBack_FirstFailureIsLoggedAgain(t *testing.T) {
	_, refused := failedConnection(t, syscall.ECONNREFUSED)
	pool := testutil.NewDB(t)
	logged := testutil.CaptureLog(t)
	a := &App{requests: newRequests(), stopped: t.Context()}
	h := a.track(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ping" {
			require.NoError(t, pool.Ping(r.Context()))
			w.WriteHeader(http.StatusNoContent)
			return
		}
		httpx.WriteError(w, r, refused)
	}))
	send(h, "GET", "/", "")
	send(h, "GET", "/", "")
	require.Equal(t, 1, len(logged.Lines(t, "a request failed")))
	send(h, "GET", "/ping", "")
	send(h, "GET", "/", "")
	require.Equal(t, 2, len(logged.Lines(t, "a request failed")))
}
