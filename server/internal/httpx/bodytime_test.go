package httpx_test

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
)

// timed returns a server that gives clients limit to send a body, and wraps the
// answers as the real one does.
func timed(t *testing.T, limit time.Duration, h http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(httpx.Recover(httpx.LimitBodyTime(limit)(h)))
	t.Cleanup(server.Close)
	return server
}

// The client sends a byte now and then, so that it is never quiet for long.
func TestLimitBodyTime_BodyThatTrickles_IsCutOff(t *testing.T) {
	for name, handler := range map[string]http.HandlerFunc{
		"while it is read":       readLogin,
		"although nobody reads":  func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) },
		"although it is ignored": func(http.ResponseWriter, *http.Request) {},
	} {
		t.Run(name, func(t *testing.T) {
			server := timed(t, 100*time.Millisecond, handler)
			conn, err := net.Dial("tcp", server.Listener.Addr().String())
			require.NoError(t, err)
			defer func() { _ = conn.Close() }()
			_, err = io.WriteString(conn, "POST / HTTP/1.1\r\nHost: na.example\r\nContent-Length: 100000\r\n\r\n")
			require.NoError(t, err)
			go func() {
				for {
					if _, err := io.WriteString(conn, "x"); err != nil {
						return
					}
					time.Sleep(5 * time.Millisecond)
				}
			}()

			require.NoError(t, conn.SetReadDeadline(time.Now().Add(10*time.Second)))
			_, err = io.Copy(io.Discard, conn) // until the server closes the connection
			assert.NotErrorIs(t, err, os.ErrDeadlineExceeded, "the connection is still open")
		})
	}
}

func TestLimitBodyTime_HandlerThatWorksLonger_IsNotDisturbed(t *testing.T) {
	const limit = 50 * time.Millisecond
	for name, tc := range map[string]struct{ method, body string }{
		"after reading the body": {"POST", `{"password":"12345"}`},
		"without a body":         {"POST", ""},
		"get":                    {"GET", ""},
	} {
		t.Run(name, func(t *testing.T) {
			server := timed(t, limit, func(w http.ResponseWriter, r *http.Request) {
				begun := time.Now()
				_, err := io.ReadAll(r.Body)
				assert.NoError(t, err)
				select {
				case <-r.Context().Done():
					t.Errorf("cancelled after %v", time.Since(begun))
				case <-time.After(6 * limit):
				}
				w.WriteHeader(http.StatusNoContent)
			})
			r, err := http.NewRequest(tc.method, server.URL, strings.NewReader(tc.body))
			require.NoError(t, err)
			// The second request uses the same connection.
			for range 2 {
				r.Body = io.NopCloser(strings.NewReader(tc.body))
				res, err := http.DefaultClient.Do(r)
				require.NoError(t, err)
				require.NoError(t, res.Body.Close())
				assert.Equal(t, http.StatusNoContent, res.StatusCode)
			}
		})
	}
}

// deadlines records the read deadlines that are set on the connection.
type deadlines struct {
	http.ResponseWriter
	set []time.Time
}

func (d *deadlines) SetReadDeadline(at time.Time) error {
	d.set = append(d.set, at)
	return nil
}

// Go 1.27 removes the deadline by itself at the end of the body, which its
// documentation does not promise.
func TestLimitBodyTime_RemovesTheDeadlineAtTheEndOfTheBody(t *testing.T) {
	conn := &deadlines{ResponseWriter: httptest.NewRecorder()}
	h := httpx.LimitBodyTime(time.Hour)(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		_, err := io.ReadFull(r.Body, make([]byte, 2))
		assert.NoError(t, err)
		assert.Len(t, conn.set, 1, "there is more to read")
		_, err = io.Copy(io.Discard, r.Body)
		assert.NoError(t, err)
		assert.Len(t, conn.set, 2)
	}))
	h.ServeHTTP(conn, httptest.NewRequest("POST", "/", strings.NewReader("body")))
	assert.WithinDuration(t, time.Now().Add(time.Hour), conn.set[0], time.Minute)
	assert.Zero(t, conn.set[1])

	conn.set = nil
	h = httpx.LimitBodyTime(time.Hour)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	h.ServeHTTP(conn, httptest.NewRequest("GET", "/", nil))
	assert.Empty(t, conn.set)
}
