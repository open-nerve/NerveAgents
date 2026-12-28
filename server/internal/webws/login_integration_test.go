//go:build integration

package webws_test

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
	"github.com/open-nerve/nerveagents/server/internal/webws"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const origin = "https://na.example"

// browser is what a browser sends along with its requests.
type browser struct {
	t      *testing.T
	server string
	header http.Header
}

func (b browser) post(path, body string) *http.Response {
	b.t.Helper()
	r, err := http.NewRequestWithContext(b.t.Context(), http.MethodPost, b.server+path, strings.NewReader(body))
	require.NoError(b.t, err)
	r.Header = b.header.Clone()
	r.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(r)
	require.NoError(b.t, err)
	require.NoError(b.t, res.Body.Close())
	require.Less(b.t, res.StatusCode, 300)
	return res
}

// signIn returns a browser with a login of its own.
func (b browser) signIn(password string) browser {
	b.t.Helper()
	signedIn := browser{b.t, b.server, b.header.Clone()}
	for _, cookie := range b.post("/login", `{"password":"`+password+`"}`).Cookies() {
		signedIn.header.Add("Cookie", cookie.Name+"="+cookie.Value)
	}
	return signedIn
}

func (b browser) connect() *testutil.WebClient {
	b.t.Helper()
	return testutil.DialWeb(b.t, b.server+"/ws", b.header)
}

func TestHub_WithRealLogins(t *testing.T) {
	const password, another = "correct horse battery", "a-new-password"
	account := auth.New(store.New(testutil.NewDB(t), testutil.NewRecorder(t)), origin, "test", time.Now)
	require.NoError(t, account.EnsureInitialAccount(t.Context(), password))
	hub := webws.New(webws.Deps{LoginValid: account.SessionValid}, webws.Options{})
	account.OnRevoked(hub.CloseWebSessions)

	r := chi.NewRouter()
	r.Use(httpx.Recover)
	r.With(account.RequireSameOrigin).Group(account.Routes)
	r.With(account.RequireSameOriginForWebSocket, account.RequireLogin).Get("/ws", hub.ServeHTTP)
	server := httptest.NewServer(r)
	defer server.Close()
	defer func() { assert.NoError(t, hub.Close(t.Context())) }()

	stranger := browser{t, server.URL, http.Header{"Origin": {origin}}}
	owner := stranger.signIn(password)
	refused := func(status int, change func(http.Header)) {
		t.Helper()
		header := owner.header.Clone()
		change(header)
		_, res, err := testutil.TryDialWeb(t, server.URL+"/ws", header)
		require.Error(t, err)
		require.NotNil(t, res, "%v", err)
		assert.Equal(t, status, res.StatusCode)
	}
	refused(401, func(h http.Header) { h.Del("Cookie") })
	refused(401, func(h http.Header) { h.Set("Cookie", "nerveagents_session=made-up") })
	refused(403, func(h http.Header) { h.Del("Origin") })
	refused(403, func(h http.Header) { h.Set("Origin", "https://evil.example") })

	first, second := owner.connect(), owner.connect() // two tabs
	other := stranger.signIn(password).connect()
	owner.post("/password", `{"currentPassword":"`+password+`","newPassword":"`+another+`"}`)
	assert.Equal(t, webws.StatusLoginEnded, other.ExpectClosed())
	hub.Publish(push.Event{Message: machineRemoved(m1)})
	for _, page := range []*testutil.WebClient{first, second} {
		assert.Equal(t, machineRemoved(m1), testutil.Pushed[any](page), "whoever changes the password stays")
	}

	other = stranger.signIn(another).connect()
	owner.post("/logout", "")
	for _, page := range []*testutil.WebClient{first, second} {
		assert.Equal(t, webws.StatusLoginEnded, page.ExpectClosed())
	}
	hub.Publish(push.Event{Message: machineRemoved(m2)})
	assert.Equal(t, machineRemoved(m2), testutil.Pushed[any](other))
	refused(401, func(http.Header) {})
}
