//go:build integration

package auth_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const (
	publicURL = "https://na.example"
	password  = "initial-secret"
	timeout   = 20 * time.Second // ends a test that would otherwise hang

	day = 24 * time.Hour
)

// site is a server with only the routes of the account.
type site struct {
	t       *testing.T
	pool    *pgxpool.Pool
	auth    *auth.Service
	handler http.Handler
	log     *testutil.Log

	mu      sync.Mutex
	now     time.Time
	revoked [][]string
}

func newSite(t *testing.T, publicURL string) *site {
	t.Helper()
	s := &site{t: t, pool: testutil.NewDB(t), log: testutil.CaptureLog(t), now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
	s.auth = auth.New(store.New(s.pool, testutil.NewRecorder(t)), publicURL, "1.2.3", s.clock)
	s.auth.MakeHashesCheap()
	s.auth.OnRevoked(func(ids []string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.revoked = append(s.revoked, ids)
	})
	require.NoError(t, s.auth.EnsureInitialAccount(t.Context(), password))

	r := chi.NewRouter()
	r.Use(s.auth.RequireSameOrigin)
	s.auth.Routes(r)
	r.With(s.auth.RequireLogin).Get("/web-session-id", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(auth.WebSessionID(r.Context())))
	})
	s.handler = r
	return s
}

func (s *site) clock() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now
}

func (s *site) wait(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = s.now.Add(d)
}

func (s *site) allRevoked() [][]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.revoked
}

type option func(*http.Request)

func from(address string) option { return func(r *http.Request) { r.RemoteAddr = address + ":5000" } }

func with(name, value string) option {
	return func(r *http.Request) { r.Header.Set(name, value) }
}

func signedInWith(cookie *http.Cookie) option { return func(r *http.Request) { r.AddCookie(cookie) } }

func device(cookie *http.Cookie) option { return signedInWith(cookie) }

func until(ctx context.Context) option { return func(r *http.Request) { *r = *r.WithContext(ctx) } }

// send makes a request as the web page would, and checks that the answer has
// the format of the protocol.
func (s *site) send(method, path, body string, options ...option) *httptest.ResponseRecorder {
	s.t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Origin", publicURL)
	for _, o := range options {
		o(r)
	}
	res := httptest.NewRecorder()
	s.handler.ServeHTTP(res, r)

	switch {
	case res.Code >= 400:
		assert.NoError(s.t, protocol.Validate("ErrorBody", res.Body.Bytes()), "%s %s: %s", method, path, res.Body)
	case res.Code == http.StatusNoContent:
		assert.Empty(s.t, res.Body.String())
	case path != "/web-session-id":
		assert.NoError(s.t, protocol.Validate("Me", res.Body.Bytes()), "%s %s: %s", method, path, res.Body)
	}
	return res
}

func (s *site) login(password string, options ...option) *httptest.ResponseRecorder {
	s.t.Helper()
	body, err := json.Marshal(protocol.LoginRequest{Password: password})
	require.NoError(s.t, err)
	return s.send("POST", "/login", string(body), options...)
}

func (s *site) changePassword(current, next string, options ...option) *httptest.ResponseRecorder {
	s.t.Helper()
	body, err := json.Marshal(protocol.ChangePasswordRequest{CurrentPassword: current, NewPassword: next})
	require.NoError(s.t, err)
	return s.send("POST", "/password", string(body), options...)
}

const (
	loginCookie  = "nerveagents_session"
	deviceCookie = "nerveagents_device"
)

// cookiesOf returns the cookies that the answer sets, by name.
func cookiesOf(t *testing.T, res *httptest.ResponseRecorder) map[string]*http.Cookie {
	t.Helper()
	cookies := map[string]*http.Cookie{}
	for _, cookie := range res.Result().Cookies() {
		assert.NotContains(t, cookies, cookie.Name, "set twice")
		cookies[cookie.Name] = cookie
	}
	return cookies
}

// cookieOf returns the cookie of the login that the answer sets.
func cookieOf(t *testing.T, res *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	cookie := cookiesOf(t, res)[loginCookie]
	require.NotNil(t, cookie)
	return cookie
}

// deviceOf returns the cookie that the answer sets to recognise the browser.
func deviceOf(t *testing.T, res *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	cookie := cookiesOf(t, res)[deviceCookie]
	require.NotNil(t, cookie)
	return cookie
}

// signIn returns the cookie of a new login, and its id.
func (s *site) signIn(options ...option) (*http.Cookie, string) {
	s.t.Helper()
	res := s.login(password, options...)
	require.Equal(s.t, http.StatusOK, res.Code, res.Body.String())
	cookie := cookieOf(s.t, res)
	return cookie, s.send("GET", "/web-session-id", "", signedInWith(cookie)).Body.String()
}

func (s *site) signedIn(cookie *http.Cookie) bool {
	s.t.Helper()
	res := s.send("GET", "/me", "", signedInWith(cookie))
	if res.Code != http.StatusOK {
		requireError(s.t, res, http.StatusUnauthorized, protocol.ErrorCodeUnauthorized)
	}
	return res.Code == http.StatusOK
}

func (s *site) countWebSessions() (n int) {
	s.t.Helper()
	require.NoError(s.t, s.pool.QueryRow(s.t.Context(), `SELECT count(*) FROM web_session`).Scan(&n))
	return n
}

func requireError(t *testing.T, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	var body protocol.ErrorBody
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	assert.Equal(t, code, body.Error.Code)
}

func TestInitialAccount_OnlyTheFirstStartUsesTheVariable(t *testing.T) {
	s := newSite(t, publicURL)
	require.NoError(t, s.auth.EnsureInitialAccount(t.Context(), "another-secret"))
	require.NoError(t, s.auth.EnsureInitialAccount(t.Context(), "weak"), "it is not looked at any more")
	assert.Equal(t, http.StatusOK, s.login(password).Code)
	requireError(t, s.login("another-secret"), 403, protocol.ErrorCodePasswordIncorrect)
}

func TestInitialAccount_WeakPassword_IsRefused(t *testing.T) {
	pool := testutil.NewDB(t)
	service := auth.New(store.New(pool, testutil.NewRecorder(t)), publicURL, "1.2.3", time.Now)
	err := service.EnsureInitialAccount(t.Context(), "too-short")
	var weak *apierr.Error
	require.ErrorAs(t, err, &weak)
	assert.Equal(t, protocol.ErrorCodePasswordTooWeak, weak.Code)
	assert.NotContains(t, err.Error(), "too-short")

	var accounts int
	require.NoError(t, pool.QueryRow(t.Context(), `SELECT count(*) FROM account`).Scan(&accounts))
	assert.Zero(t, accounts)
}

func TestInitialAccount_ServersThatStartTogether_AgreeOnOne(t *testing.T) {
	pool := testutil.NewDB(t)
	const servers = 8
	var hashing sync.WaitGroup // all have seen that there is no account
	hashing.Add(servers)
	errs := make(chan error, servers)
	for i := range servers {
		service := auth.New(store.New(pool, testutil.NewRecorder(t)), publicURL, "1.2.3", time.Now)
		service.MakeHashesCheap()
		service.AroundHashes(func(compute func()) { hashing.Done(); hashing.Wait(); compute() })
		go func() { errs <- service.EnsureInitialAccount(t.Context(), fmt.Sprintf("password-of-%d", i)) }()
	}
	for range servers {
		require.NoError(t, <-errs)
	}
	var accounts int
	require.NoError(t, pool.QueryRow(t.Context(), `SELECT count(*) FROM account`).Scan(&accounts))
	assert.Equal(t, 1, accounts)
}

func TestLogin_FromSigningInToSigningOut(t *testing.T) {
	s := newSite(t, publicURL)
	requireError(t, s.send("GET", "/me", ""), 401, protocol.ErrorCodeUnauthorized)
	requireError(t, s.send("POST", "/logout", ""), 401, protocol.ErrorCodeUnauthorized)
	requireError(t, s.changePassword(password, "a-new-password"), 401, protocol.ErrorCodeUnauthorized)

	res := s.login(password)
	require.Equal(t, http.StatusOK, res.Code)
	assert.JSONEq(t, `{"serverVersion":"1.2.3","edgeVersion":"1.2.3"}`, res.Body.String())
	cookie := cookieOf(t, res)
	id := s.send("GET", "/web-session-id", "", signedInWith(cookie)).Body.String()
	assert.True(t, ids.Valid(id), id)

	me := s.send("GET", "/me", "", signedInWith(cookie))
	assert.Equal(t, http.StatusOK, me.Code)
	assert.JSONEq(t, res.Body.String(), me.Body.String())
	assert.Empty(t, me.Result().Cookies())

	other, _ := s.signIn()
	out := s.send("POST", "/logout", "", signedInWith(cookie))
	assert.Equal(t, http.StatusNoContent, out.Code)
	removed := cookieOf(t, out)
	assert.Equal(t, cookie.Name, removed.Name)
	assert.Equal(t, cookie.Path, removed.Path)
	assert.Empty(t, removed.Value)
	assert.Negative(t, removed.MaxAge)

	assert.False(t, s.signedIn(cookie))
	assert.True(t, s.signedIn(other), "another browser")
	assert.Equal(t, [][]string{{id}}, s.allRevoked())
}

func TestLogin_WrongPassword(t *testing.T) {
	s := newSite(t, publicURL)
	for _, wrong := range []string{"wrong", password + " ", strings.ToUpper(password), strings.Repeat("x", 5000)} {
		res := s.login(wrong, from("203.0.113.1"))
		requireError(t, res, 403, protocol.ErrorCodePasswordIncorrect)
		assert.Empty(t, res.Result().Cookies())
	}
	assert.Zero(t, s.countWebSessions())
}

// It cannot be the right one, and must not take up memory and a place in the
// queue.
func TestLogin_PasswordThatIsTooLong_IsWrongWithoutAHash(t *testing.T) {
	s := newSite(t, publicURL)
	owner, _ := s.signIn()
	s.auth.AroundHashes(func(compute func()) { t.Error("computes a hash"); compute() })
	long := strings.Repeat("ab", 512) + "c"
	requireError(t, s.login(long), 403, protocol.ErrorCodePasswordIncorrect)
	requireError(t, s.changePassword(long, "a-new-password", signedInWith(owner)), 403, protocol.ErrorCodePasswordIncorrect)
	assert.Equal(t, 2, s.auth.CountedFailures())
}

func TestLogin_LongestPassword_IsAccepted(t *testing.T) {
	s := newSite(t, publicURL)
	owner, _ := s.signIn()
	longest := strings.Repeat("ab", 512)
	require.Equal(t, http.StatusNoContent, s.changePassword(password, longest, signedInWith(owner)).Code)
	assert.Equal(t, http.StatusOK, s.login(longest).Code)
}

func TestLogin_InvalidBody_IsNotAFailure(t *testing.T) {
	s := newSite(t, publicURL)
	requireError(t, s.send("POST", "/login", `{"password":1}`), 400, protocol.ErrorCodeInvalidRequest)
	// Nobody has signed in yet, so it takes little to be too much.
	body := func(size int) string {
		return `{"password":"` + strings.Repeat("x", size-len(`{"password":""}`)) + `"}`
	}
	requireError(t, s.send("POST", "/login", body(16<<10+1)), 413, protocol.ErrorCodeInvalidRequest)
	assert.Zero(t, s.auth.CountedFailures())
	requireError(t, s.send("POST", "/login", body(16<<10)), 403, protocol.ErrorCodePasswordIncorrect)
	// The last one is the one that is checked and used.
	assert.Equal(t, 200, s.send("POST", "/login", `{"password":"wrong","password":"`+password+`"}`).Code)
}

func TestLogin_MadeUpCookies_AreRefused(t *testing.T) {
	s := newSite(t, publicURL)
	cookie, id := s.signIn()
	var hash []byte
	require.NoError(t, s.pool.QueryRow(t.Context(), `SELECT token_hash FROM web_session`).Scan(&hash))
	for _, value := range []string{"", "x", id, string(hash), cookie.Value + "x", cookie.Value[1:], strings.ToLower(cookie.Value)} {
		assert.False(t, s.signedIn(&http.Cookie{Name: cookie.Name, Value: value}), "%q", value)
	}
	assert.False(t, s.signedIn(&http.Cookie{Name: "other", Value: cookie.Value}))
}

func TestCookie_Attributes(t *testing.T) {
	for name, tc := range map[string]struct {
		publicURL, path string
		secure          bool
	}{
		"https":               {"https://na.example", "/", true},
		"http":                {"http://192.168.1.5:8080", "/", false},
		"https below a path":  {"https://example.com/nerve", "/nerve", true},
		"http below a path":   {"http://example.com/a/B", "/a/B", false},
		"https in upper case": {"HTTPS://na.example", "/", true},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, tc.publicURL)
			origin := with("Origin", strings.Join(strings.SplitN(tc.publicURL, "/", 4)[:3], "/"))
			res := s.login(password, origin)
			require.Equal(t, http.StatusOK, res.Code)
			require.Len(t, cookiesOf(t, res), 2)
			cookie, known := cookieOf(t, res), deviceOf(t, res)
			assert.Len(t, cookie.Value, 43)
			assert.Equal(t, 30*24*60*60, cookie.MaxAge)
			assert.Equal(t, 365*24*60*60, known.MaxAge)
			for _, cookie := range []*http.Cookie{cookie, known} {
				assert.Equal(t, tc.path, cookie.Path)
				assert.True(t, cookie.HttpOnly)
				assert.Equal(t, http.SameSiteStrictMode, cookie.SameSite)
				assert.Equal(t, tc.secure, cookie.Secure)
				assert.Empty(t, cookie.Domain, "other hosts must not get it")
			}

			// Browsers only remove a cookie if it is described the same way.
			removed := cookieOf(t, s.send("POST", "/logout", "", origin, signedInWith(cookie)))
			assert.Equal(t, []any{tc.path, tc.secure, true, http.SameSiteStrictMode},
				[]any{removed.Path, removed.Secure, removed.HttpOnly, removed.SameSite})
		})
	}
}

func TestLogin_EndsAfter30DaysWithoutUse(t *testing.T) {
	s := newSite(t, publicURL)
	cookie, _ := s.signIn()
	s.wait(30*day - time.Second)
	untouched, _ := s.signIn(from("203.0.113.9")) // removes only what has expired
	assert.True(t, s.signedIn(cookie))            // renews it
	s.wait(30*day - time.Second)
	assert.True(t, s.signedIn(cookie))
	s.wait(30 * day)
	assert.False(t, s.signedIn(cookie))
	assert.False(t, s.signedIn(untouched))
}

// Whoever has just passed RequireLogin may have been signed out a moment later.
func TestSessionValid_SaysWhetherTheLoginIsStillThere(t *testing.T) {
	s := newSite(t, publicURL)
	valid := func(id string) bool {
		t.Helper()
		yes, err := s.auth.SessionValid(t.Context(), id)
		require.NoError(t, err)
		return yes
	}
	out, outID := s.signIn()
	_, otherID := s.signIn()
	kept, keptID := s.signIn()
	assert.True(t, valid(outID))
	assert.False(t, valid(ids.New()))
	assert.False(t, valid(""))

	require.Equal(t, http.StatusNoContent, s.send("POST", "/logout", "", signedInWith(out)).Code)
	assert.False(t, valid(outID))
	assert.True(t, valid(otherID))
	require.Equal(t, http.StatusNoContent, s.changePassword(password, "a-new-password", signedInWith(kept)).Code)
	assert.False(t, valid(otherID))
	assert.True(t, valid(keptID))
	s.wait(30 * day)
	assert.False(t, valid(keptID))

	s.pool.Close()
	_, err := s.auth.SessionValid(t.Context(), keptID)
	assert.Error(t, err, "nobody knows")
}

func TestLogin_IsRenewedAtMostOncePerHour(t *testing.T) {
	s := newSite(t, publicURL)
	cookie, _ := s.signIn()
	expiresAt := func() (at time.Time) {
		require.NoError(t, s.pool.QueryRow(t.Context(), `SELECT expires_at FROM web_session`).Scan(&at))
		return at.UTC()
	}
	first := expiresAt()
	assert.Equal(t, s.clock().Add(30*day), first)

	s.wait(time.Hour)
	assert.Empty(t, s.send("GET", "/me", "", signedInWith(cookie)).Result().Cookies())
	assert.Equal(t, first, expiresAt())

	s.wait(time.Second)
	again := cookieOf(t, s.send("GET", "/me", "", signedInWith(cookie)))
	assert.Equal(t, cookie.Raw, again.Raw)
	assert.Equal(t, s.clock().Add(30*day), expiresAt())

	assert.Empty(t, s.send("GET", "/me", "", signedInWith(cookie)).Result().Cookies())

	// Signing out after an hour must not renew the cookie as well.
	s.wait(2 * time.Hour)
	assert.Negative(t, cookieOf(t, s.send("POST", "/logout", "", signedInWith(cookie))).MaxAge)
}

func TestLogin_EndedWhileItIsRenewed_IsNotValid(t *testing.T) {
	s := newSite(t, publicURL)
	cookie, id := s.signIn()
	s.wait(2 * time.Hour)
	tx, err := s.pool.Begin(t.Context())
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(context.Background()) }()
	_, err = tx.Exec(t.Context(), `DELETE FROM web_session WHERE id = $1`, id)
	require.NoError(t, err)

	answer := make(chan *httptest.ResponseRecorder, 1)
	go func() { answer <- s.send("GET", "/me", "", signedInWith(cookie)) }()
	s.waitUntilBlocked()
	require.NoError(t, tx.Commit(t.Context()))

	res := <-answer
	requireError(t, res, 401, protocol.ErrorCodeUnauthorized)
	assert.Empty(t, res.Result().Cookies())
}

func TestLogin_ReplacesTheLoginOfTheSameBrowser_AndRemovesExpiredOnes(t *testing.T) {
	s := newSite(t, publicURL)
	_, expired := s.signIn()
	s.wait(29 * day)
	otherBrowser, _ := s.signIn()
	previous, previousID := s.signIn()
	s.wait(day)

	requireError(t, s.login("wrong", signedInWith(previous)), 403, protocol.ErrorCodePasswordIncorrect)
	assert.True(t, s.signedIn(previous), "a wrong password changes nothing")
	assert.Equal(t, 3, s.countWebSessions())

	current, _ := s.signIn(signedInWith(previous))
	assert.NotEqual(t, previous.Value, current.Value)
	assert.False(t, s.signedIn(previous))
	assert.True(t, s.signedIn(current))
	assert.True(t, s.signedIn(otherBrowser))
	assert.Equal(t, 2, s.countWebSessions())
	require.Len(t, s.allRevoked(), 1)
	assert.ElementsMatch(t, []string{expired, previousID}, s.allRevoked()[0])
}

func TestChangePassword_EndsAllOtherLogins(t *testing.T) {
	s := newSite(t, publicURL)
	current, _ := s.signIn()
	second, secondID := s.signIn()
	third, thirdID := s.signIn()

	requireError(t, s.changePassword("wrong", "a-new-password", signedInWith(current)), 403, protocol.ErrorCodePasswordIncorrect)
	requireError(t, s.changePassword(password, "too-short", signedInWith(current)), 422, protocol.ErrorCodePasswordTooWeak)
	assert.True(t, s.signedIn(second))
	assert.Empty(t, s.allRevoked())

	res := s.changePassword(password, "a-new-password", signedInWith(current))
	assert.Equal(t, http.StatusNoContent, res.Code, res.Body.String())
	assert.True(t, s.signedIn(current))
	assert.False(t, s.signedIn(second))
	assert.False(t, s.signedIn(third))
	require.Len(t, s.allRevoked(), 1)
	assert.ElementsMatch(t, []string{secondID, thirdID}, s.allRevoked()[0])

	requireError(t, s.login(password), 403, protocol.ErrorCodePasswordIncorrect)
	assert.Equal(t, http.StatusOK, s.login("a-new-password").Code)
}

// Somebody signs in with the old password while it is being changed: that login
// must not survive the change.
func TestChangePassword_WhileSomebodySignsIn_LeavesNoLoginWithTheOldOne(t *testing.T) {
	s := newSite(t, publicURL)
	owner, _ := s.signIn()

	computed, proceed := make(chan struct{}), make(chan struct{})
	var later atomic.Bool
	s.auth.AroundHashes(func(compute func()) {
		compute()
		if !later.Swap(true) { // only the login below, which comes first
			close(computed)
			<-proceed
		}
	})
	late := make(chan *httptest.ResponseRecorder, 1)
	go func() { late <- s.login(password) }()
	<-computed // and right, but the login is not stored yet

	require.Equal(t, http.StatusNoContent, s.changePassword(password, "a-new-password", signedInWith(owner)).Code)
	close(proceed)
	res := <-late
	requireError(t, res, 403, protocol.ErrorCodePasswordIncorrect)
	assert.Empty(t, res.Result().Cookies())
	assert.Equal(t, 1, s.countWebSessions())
}

// The same without control over the order, for the moments in between.
func TestChangePassword_AndSigningInAtTheSameTime(t *testing.T) {
	s := newSite(t, publicURL)
	owner, _ := s.signIn()
	current := password
	for i := range 30 {
		next := fmt.Sprintf("password-number-%d", i)
		logins := make(chan *httptest.ResponseRecorder, 4)
		for range cap(logins) {
			go func() { logins <- s.login(current, from(fmt.Sprintf("203.0.113.%d", i))) }()
		}
		require.Equal(t, http.StatusNoContent, s.changePassword(current, next, signedInWith(owner)).Code)
		for range cap(logins) {
			if res := <-logins; res.Code == http.StatusOK {
				assert.False(t, s.signedIn(cookieOf(t, res)))
			}
		}
		current = next
		s.wait(time.Minute)
	}
}

func TestChangePassword_TwoAtTheSameTime_OneWins(t *testing.T) {
	s := newSite(t, publicURL)
	first, _ := s.signIn()
	second, _ := s.signIn()

	var once sync.Once
	s.auth.AroundHashes(func(compute func()) {
		compute()
		once.Do(func() { // by then the other one has read the current password too
			assert.Eventually(t, func() bool { return s.auth.CountedFailures() == 2 }, timeout, time.Millisecond)
		})
	})
	codes := make(chan int, 2)
	for i, cookie := range []*http.Cookie{first, second} {
		go func() {
			codes <- s.changePassword(password, fmt.Sprintf("password-number-%d", i), signedInWith(cookie)).Code
		}()
	}
	assert.ElementsMatch(t, []int{http.StatusNoContent, http.StatusForbidden}, []int{<-codes, <-codes})
	assert.Equal(t, 1, s.countWebSessions())
}

func TestFailures_SixthAttemptIsLocked_ForAMinute(t *testing.T) {
	s := newSite(t, publicURL)
	owner, _ := s.signIn(from("203.0.113.2"))
	for range 5 {
		requireError(t, s.login("wrong", from("203.0.113.1")), 403, protocol.ErrorCodePasswordIncorrect)
	}
	s.wait(500 * time.Millisecond)
	res := s.login(password, from("203.0.113.1"))
	requireError(t, res, 429, protocol.ErrorCodeRateLimited)
	assert.Equal(t, "60", res.Header().Get("Retry-After"), "rounded up")
	requireError(t, s.changePassword(password, "a-new-password", from("203.0.113.1"), signedInWith(owner)), 429, protocol.ErrorCodeRateLimited)
	assert.Equal(t, http.StatusOK, s.login(password, from("203.0.113.2")).Code)
	assert.True(t, s.signedIn(owner))

	s.wait(time.Minute)
	assert.Equal(t, http.StatusOK, s.login(password, from("203.0.113.1")).Code)
}

func TestFailures_WrongCurrentPassword_CountsToo(t *testing.T) {
	s := newSite(t, publicURL)
	owner, _ := s.signIn()
	for range 3 {
		requireError(t, s.changePassword("wrong", "a-new-password", signedInWith(owner)), 403, protocol.ErrorCodePasswordIncorrect)
	}
	for range 2 {
		requireError(t, s.login("wrong"), 403, protocol.ErrorCodePasswordIncorrect)
	}
	requireError(t, s.changePassword(password, "a-new-password", signedInWith(owner)), 429, protocol.ErrorCodeRateLimited)
	requireError(t, s.login(password), 429, protocol.ErrorCodeRateLimited)
}

// All requests come from the address of the proxy. Somebody outside who guesses
// passwords must not lock out the owner.
func TestFailures_BehindAProxy_AreCountedPerClient(t *testing.T) { // 重点检查 5
	s := newSite(t, publicURL)
	proxied := func(client string) []option {
		return []option{from("172.18.0.2"), with("X-Forwarded-For", client)}
	}
	for range 5 {
		requireError(t, s.login("wrong", proxied("198.51.100.7")...), 403, protocol.ErrorCodePasswordIncorrect)
	}
	// What the attacker writes into the header comes before what the proxy adds.
	requireError(t, s.login(password, proxied("203.0.113.1, 198.51.100.7")...), 429, protocol.ErrorCodeRateLimited)
	assert.Equal(t, http.StatusOK, s.login(password, proxied("203.0.113.1")...).Code)
}

func TestFailures_HeaderOfAPublicPeer_IsIgnored(t *testing.T) {
	s := newSite(t, publicURL)
	for i := range 5 {
		res := s.login("wrong", from("198.51.100.7"), with("X-Forwarded-For", fmt.Sprintf("203.0.113.%d", i)))
		requireError(t, res, 403, protocol.ErrorCodePasswordIncorrect)
	}
	requireError(t, s.login(password, from("198.51.100.7"), with("X-Forwarded-For", "203.0.113.99")), 429, protocol.ErrorCodeRateLimited)
}

func TestFailures_ForgedHeaderFromTheLocalNetwork_IsLockedAfter60(t *testing.T) {
	s := newSite(t, publicURL)
	forged := func(i int) []option {
		return []option{from("192.168.1.9"), with("X-Forwarded-For", fmt.Sprintf("203.0.113.%d", i))}
	}
	for i := range 60 {
		requireError(t, s.login("wrong", forged(i)...), 403, protocol.ErrorCodePasswordIncorrect)
	}
	requireError(t, s.login(password, forged(60)...), 429, protocol.ErrorCodeRateLimited)
}

func TestFailures_AttemptsAtTheSameTime_CannotPassTheLimit(t *testing.T) {
	s := newSite(t, publicURL)
	release := make(chan struct{})
	s.auth.AroundHashes(func(compute func()) { <-release; compute() })
	answers := make(chan int, 20)
	for range cap(answers) {
		go func() { answers <- s.login("wrong").Code }()
	}
	// None has been found wrong yet.
	for range 15 {
		select {
		case code := <-answers:
			require.Equal(t, http.StatusTooManyRequests, code)
		case <-time.After(timeout):
			close(release)
			t.Fatal("more than five attempts are being checked")
		}
	}
	close(release)
	for range 5 {
		assert.Equal(t, http.StatusForbidden, <-answers)
	}
}

// heldHashes makes every hash that begins from now on wait for its release. It
// returns once a login from a browser that nobody knows has begun with one; its
// answer comes later.
func (s *site) heldHashes() (h *holding, first <-chan *httptest.ResponseRecorder) {
	s.t.Helper()
	h = &holding{started: make(chan struct{}, 100), release: make(chan struct{})}
	h.releaseAll = sync.OnceFunc(func() { close(h.release) })
	s.t.Cleanup(h.releaseAll)
	s.auth.AroundHashes(func(compute func()) {
		if h.over.Load() {
			compute()
			return
		}
		h.mu.Lock()
		h.running++
		h.most = max(h.most, h.running)
		h.mu.Unlock()
		h.started <- struct{}{}
		<-h.release
		compute()
		h.mu.Lock()
		h.running--
		h.mu.Unlock()
	})
	first = s.signingIn(password, from("203.0.113.1"))
	testutil.Receive(s.t, "the first hash", h.started)
	return h, first
}

type holding struct {
	started chan struct{}
	release chan struct{}
	over    atomic.Bool // hashes that begin now do not wait

	releaseAll func()

	mu            sync.Mutex
	running, most int
}

// signingIn is login for one that has to wait.
func (s *site) signingIn(password string, options ...option) <-chan *httptest.ResponseRecorder {
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- s.login(password, options...) }()
	return done
}

// crowd has n strangers try to sign in, each from an address of its own.
func (s *site) crowd(n int, password string) <-chan *httptest.ResponseRecorder {
	answers := make(chan *httptest.ResponseRecorder, n)
	for i := range n {
		go func() { answers <- s.login(password, from(fmt.Sprintf("198.51.100.%d", i))) }()
	}
	return answers
}

func TestLogin_ManyStrangersAtTheSameTime_16WaitAndTheRestIsRefused(t *testing.T) {
	s := newSite(t, publicURL)
	h, first := s.heldHashes()
	answers := s.crowd(20, password)
	for range 4 {
		res := testutil.Receive(t, "a refusal", answers)
		requireError(t, res, 429, protocol.ErrorCodeRateLimited)
		assert.Equal(t, "5", res.Header().Get("Retry-After"))
	}
	testutil.MustWait(t, answers)
	assert.Equal(t, 17, s.auth.CountedFailures(), "the password of the others was not checked")

	h.release <- struct{}{} // now one of those that wait has its turn, and there is room for another
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the first login", first).Code)
	testutil.Receive(t, "the second hash", h.started)
	late := s.signingIn(password, from("203.0.113.2"))
	testutil.MustWait(t, late)
	requireError(t, s.login(password, from("203.0.113.3")), 429, protocol.ErrorCodeRateLimited)

	h.releaseAll()
	for range 16 {
		assert.Equal(t, http.StatusOK, testutil.Receive(t, "a login", answers).Code)
	}
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the late login", late).Code)
	assert.Equal(t, 1, h.most)
	assert.Zero(t, s.auth.CountedFailures())
}

// Without a place of its own, a browser that has signed in before would have to wait
// for everybody who guesses.
func TestLogin_WhileManyStrangersGuess_AKnownBrowserDoesNotWait(t *testing.T) {
	s := newSite(t, publicURL)
	res := s.login(password)
	owner, known := cookieOf(t, res), deviceOf(t, res)
	h, first := s.heldHashes()
	answers := s.crowd(20, "wrong")
	for range 4 {
		requireError(t, testutil.Receive(t, "a refusal", answers), 429, protocol.ErrorCodeRateLimited)
	}
	h.over.Store(true) // from now on a hash takes no time, for those who get to it

	res = testutil.Receive(t, "the login of the known browser", s.signingIn(password, device(known)))
	require.Equal(t, http.StatusOK, res.Code, res.Body.String())
	changed := make(chan *httptest.ResponseRecorder, 1)
	go func() { changed <- s.changePassword(password, "a-new-password", signedInWith(owner)) }()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the change of the password", changed).Code)

	testutil.MustWait(t, answers)
	h.releaseAll()
	for range 16 {
		requireError(t, testutil.Receive(t, "an answer", answers), 403, protocol.ErrorCodePasswordIncorrect)
	}
	requireError(t, testutil.Receive(t, "the first login", first), 403, protocol.ErrorCodePasswordIncorrect) // no longer the password
}

func TestLogin_KnownBrowsersAndStrangers_ComputeAtMostTwoHashes(t *testing.T) {
	s := newSite(t, publicURL)
	var known []*http.Cookie
	for range 5 {
		known = append(known, deviceOf(t, s.login(password)))
	}
	h, first := s.heldHashes()
	strangers := s.crowd(10, password)
	browsers := make(chan *httptest.ResponseRecorder, 2*len(known))
	for i := range cap(browsers) {
		go func() { browsers <- s.login(password, device(known[i%len(known)])) }()
	}
	testutil.Receive(t, "a hash for a known browser", h.started)
	// Each attempt counts from before its hash until it was found right.
	require.Eventually(t, func() bool { return s.auth.CountedFailures() == 21 }, timeout, time.Millisecond)
	testutil.MustWait(t, h.started)
	for range 21 {
		h.release <- struct{}{} // one after the other, so that the rest has every chance to start too early
	}
	for range 10 {
		assert.Equal(t, http.StatusOK, testutil.Receive(t, "a login of a stranger", strangers).Code)
		assert.Equal(t, http.StatusOK, testutil.Receive(t, "a login of a known browser", browsers).Code)
	}
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the first login", first).Code)
	assert.Equal(t, 2, h.most)
}

// Whoever has gone away must not keep a place in the queue.
func TestLogin_ClientGoesAwayWhileWaiting_LeavesTheQueue(t *testing.T) {
	s := newSite(t, publicURL)
	h, first := s.heldHashes()

	ended := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.handler.ServeHTTP(w, r)
		close(ended)
	}))
	defer server.Close()
	defer h.releaseAll()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	r, err := http.NewRequestWithContext(ctx, "POST", server.URL+"/login", strings.NewReader(`{"password":"wrong"}`))
	require.NoError(t, err)
	r.Header.Set("Origin", publicURL)
	gone := make(chan struct{})
	go func() {
		defer close(gone)
		if res, err := http.DefaultClient.Do(r); err == nil {
			_ = res.Body.Close()
		}
	}()
	require.Eventually(t, func() bool { return s.auth.CountedFailures() == 3 }, timeout, time.Millisecond) // 1 + source and proxy
	cancel()
	<-gone
	select {
	case <-ended:
	case <-time.After(timeout):
		t.Fatal("the request is still waiting")
	}
	assert.Equal(t, 1, s.auth.CountedFailures(), "its password was not checked")

	answers := s.crowd(17, password)
	requireError(t, testutil.Receive(t, "the refusal of the one too many", answers), 429, protocol.ErrorCodeRateLimited)
	testutil.MustWait(t, answers)
	h.releaseAll()
	for range 16 {
		assert.Equal(t, http.StatusOK, testutil.Receive(t, "a login", answers).Code)
	}
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the first login", first).Code)
}

// Strangers with twelve networks fill the limit of the proxy minute after
// minute. Whoever has signed in before must not notice.
func TestFailures_BehindAProxy_StrangersCannotLockOutAKnownBrowser(t *testing.T) { // 重点检查 5
	s := newSite(t, publicURL)
	proxied := func(client string, more ...option) []option {
		return append([]option{from("172.18.0.2"), with("X-Forwarded-For", client)}, more...)
	}
	res := s.login(password, proxied("203.0.113.1")...)
	require.Equal(t, http.StatusOK, res.Code)
	owner, known, current := cookieOf(t, res), deviceOf(t, res), password

	for minute := range 10 {
		for network := range 12 {
			for range 5 {
				res := s.login("wrong", proxied(fmt.Sprintf("2001:db8:0:%x::1", network))...)
				requireError(t, res, 403, protocol.ErrorCodePasswordIncorrect)
			}
		}
		requireError(t, s.login(current, proxied("203.0.113.1")...), 429, protocol.ErrorCodeRateLimited) // a new browser

		require.Equal(t, http.StatusOK, s.login(current, proxied("203.0.113.1", device(known))...).Code)
		next := fmt.Sprintf("password-number-%d", minute)
		res := s.changePassword(current, next, proxied("203.0.113.1", signedInWith(owner), device(known))...)
		require.Equal(t, http.StatusNoContent, res.Code, res.Body.String())
		known, current = deviceOf(t, res), next
		s.wait(time.Minute)
	}
}

func TestFailures_OfAKnownBrowser_LockThatBrowserOnly(t *testing.T) {
	s := newSite(t, publicURL)
	first, second := deviceOf(t, s.login(password)), deviceOf(t, s.login(password))
	for range 5 {
		requireError(t, s.login("wrong", device(first)), 403, protocol.ErrorCodePasswordIncorrect)
	}
	requireError(t, s.login(password, device(first)), 429, protocol.ErrorCodeRateLimited)
	requireError(t, s.login(password, device(first), from("203.0.113.8")), 429, protocol.ErrorCodeRateLimited)
	assert.Equal(t, http.StatusOK, s.login(password, device(second)).Code)
	assert.Equal(t, 5, s.auth.CountedFailures(), "none of them counts for the address")
	assert.Equal(t, http.StatusOK, s.login(password).Code)

	s.wait(time.Minute)
	assert.Equal(t, http.StatusOK, s.login(password, device(first)).Code)
}

func TestDevice_MadeUpOrOutdated_DoesNotCount(t *testing.T) {
	s := newSite(t, publicURL)
	res := s.login(password)
	owner, outdated := cookieOf(t, res), deviceOf(t, res)
	res = s.changePassword(password, "a-new-password", signedInWith(owner), device(outdated))
	require.Equal(t, http.StatusNoContent, res.Code)
	valid := deviceOf(t, res)
	other := deviceOf(t, s.login("a-new-password"))

	for range 5 {
		requireError(t, s.login("wrong"), 403, protocol.ErrorCodePasswordIncorrect)
	}
	// This address is locked: whoever gets through has been recognised.
	id, mac, _ := strings.Cut(valid.Value, ".")
	_, otherMAC, _ := strings.Cut(other.Value, ".")
	unkeyed := sha256.Sum256([]byte(id))
	for name, value := range map[string]string{
		"before the change":  outdated.Value,
		"empty":              "",
		"id only":            id,
		"no code":            id + ".",
		"no id":              "." + mac,
		"another id":         ids.New() + "." + mac,
		"code of another":    id + "." + otherMAC,
		"code altered":       id + "." + strings.ToUpper(mac),
		"code shortened":     id + "." + mac[:len(mac)-1],
		"more behind it":     valid.Value + "A",
		"id in upper case":   strings.ToUpper(id) + "." + mac,
		"hash without a key": id + "." + base64.RawURLEncoding.EncodeToString(unkeyed[:]),
		"token of the login": owner.Value,
	} {
		res := s.login("a-new-password", device(&http.Cookie{Name: deviceCookie, Value: value}))
		assert.Equal(t, http.StatusTooManyRequests, res.Code, name)
	}
	assert.Equal(t, http.StatusOK, s.login("a-new-password", device(valid)).Code)
}

// Another server on the same host, or an older path of this one, can have left a
// cookie of the same name behind. The browser then sends all of them.
func TestDevice_SeveralOfTheSameName_OneThatIsValidCounts(t *testing.T) {
	s := newSite(t, publicURL)
	valid := deviceOf(t, s.login(password))
	elsewhere := &http.Cookie{Name: deviceCookie, Value: ids.New() + ".a-code-of-another-server"}
	broken := &http.Cookie{Name: deviceCookie, Value: "x"}
	for range 5 {
		requireError(t, s.login("wrong"), 403, protocol.ErrorCodePasswordIncorrect)
	}
	// This address is locked: whoever gets through has been recognised.
	for name, cookies := range map[string][]*http.Cookie{
		"last": {broken, elsewhere, valid}, "in the middle": {elsewhere, valid, broken}, "first": {valid, elsewhere},
	} {
		all := func(r *http.Request) {
			for _, cookie := range cookies {
				r.AddCookie(cookie)
			}
		}
		res := s.login(password, all)
		require.Equal(t, http.StatusOK, res.Code, "%s: %s", name, res.Body)
		assert.NotContains(t, cookiesOf(t, res), deviceCookie, name)
	}
	requireError(t, s.login(password, device(broken), device(elsewhere)), 429, protocol.ErrorCodeRateLimited)
}

func TestDevice_IsGivenToWhoeverHasNoValidOne(t *testing.T) {
	s := newSite(t, publicURL)
	known := deviceOf(t, s.login(password))
	assert.NotContains(t, cookiesOf(t, s.login(password, device(known))), deviceCookie)

	invalid := &http.Cookie{Name: deviceCookie, Value: known.Value + "x"}
	replaced := deviceOf(t, s.login(password, device(invalid)))
	assert.NotContains(t, cookiesOf(t, s.login(password, device(replaced))), deviceCookie)

	assert.Empty(t, s.login("wrong").Result().Cookies())
	owner, _ := s.signIn()
	assert.NotContains(t, cookiesOf(t, s.send("POST", "/logout", "", signedInWith(owner), device(known))), deviceCookie)

	// The renewed cookie of the login must not get lost beside it.
	owner, _ = s.signIn()
	s.wait(2 * time.Hour)
	assert.Len(t, cookiesOf(t, s.changePassword(password, "a-new-password", signedInWith(owner))), 2)
}

func TestDevice_IsNoReplacementForTheLoginOrThePassword(t *testing.T) {
	s := newSite(t, publicURL)
	known := deviceOf(t, s.login(password))
	requireError(t, s.send("GET", "/me", "", device(known)), 401, protocol.ErrorCodeUnauthorized)
	assert.False(t, s.signedIn(&http.Cookie{Name: loginCookie, Value: known.Value}))
	requireError(t, s.login("wrong", device(known)), 403, protocol.ErrorCodePasswordIncorrect)
	requireError(t, s.changePassword(password, "a-new-password", device(known)), 401, protocol.ErrorCodeUnauthorized)
}

// blockWrites keeps every change to the logins there are waiting until release
// is called.
func (s *site) blockWrites() (release func()) {
	s.t.Helper()
	tx, err := s.pool.Begin(s.t.Context())
	require.NoError(s.t, err)
	_, err = tx.Exec(s.t.Context(), `SELECT FROM web_session FOR UPDATE`)
	require.NoError(s.t, err)
	release = sync.OnceFunc(func() { _ = tx.Rollback(context.Background()) })
	s.t.Cleanup(release)
	return release
}

// waitUntilBlocked returns once a statement waits for a lock.
func (s *site) waitUntilBlocked() {
	s.t.Helper()
	require.Eventually(s.t, func() (waits bool) {
		err := s.pool.QueryRow(s.t.Context(), `SELECT EXISTS (SELECT FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock')`).Scan(&waits)
		return err == nil && waits
	}, timeout, time.Millisecond)
}

// The browser goes away while the database is at work. Whatever is changed has
// to be reported, or the web sockets of ended logins stay open.
func TestWriting_ClientGoesAway_IsFinishedAndReported(t *testing.T) {
	for name, tc := range map[string]struct {
		request func(s *site, options ...option) *httptest.ResponseRecorder
		status  int
	}{
		"sign out": {func(s *site, options ...option) *httptest.ResponseRecorder {
			return s.send("POST", "/logout", "", options...)
		}, http.StatusNoContent},
		"sign in again": {func(s *site, options ...option) *httptest.ResponseRecorder {
			return s.login(password, options...)
		}, http.StatusOK},
		"change the password": {func(s *site, options ...option) *httptest.ResponseRecorder {
			return s.changePassword(password, "a-new-password", options...)
		}, http.StatusNoContent},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, publicURL)
			cookie, id := s.signIn()
			ended := id
			if name == "change the password" {
				_, ended = s.signIn()
			}

			release := s.blockWrites()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			answer := make(chan *httptest.ResponseRecorder, 1)
			go func() { answer <- tc.request(s, signedInWith(cookie), until(ctx)) }()
			s.waitUntilBlocked()
			cancel()
			select {
			case res := <-answer:
				t.Fatalf("given up: %d %s", res.Code, res.Body)
			case <-time.After(50 * time.Millisecond): // it would have noticed by now
			}
			release()

			assert.Equal(t, tc.status, (<-answer).Code)
			assert.Equal(t, [][]string{{ended}}, s.allRevoked())
			var there bool
			require.NoError(t, s.pool.QueryRow(t.Context(), `SELECT EXISTS (SELECT FROM web_session WHERE id = $1)`, ended).Scan(&there))
			assert.False(t, there)
		})
	}
}

func TestWriting_ClientIsGoneBefore_DoesNotBegin(t *testing.T) {
	s := newSite(t, publicURL)
	ctx, cancel := context.WithCancel(t.Context())
	s.auth.AroundHashes(func(compute func()) { compute(); cancel() })
	assert.Equal(t, http.StatusInternalServerError, s.login(password, until(ctx)).Code)
	assert.Zero(t, s.countWebSessions())
}

func TestWriting_DatabaseHangs_IsGivenUp(t *testing.T) {
	s := newSite(t, publicURL)
	s.auth.SetWriteTimeout(50 * time.Millisecond)
	cookie, _ := s.signIn()
	release := s.blockWrites()
	for name, request := range map[string]func() *httptest.ResponseRecorder{
		"sign out": func() *httptest.ResponseRecorder { return s.send("POST", "/logout", "", signedInWith(cookie)) },
		"sign in":  func() *httptest.ResponseRecorder { return s.login(password, signedInWith(cookie)) },
	} {
		answer := make(chan *httptest.ResponseRecorder, 1)
		go func() { answer <- request() }()
		select {
		case res := <-answer:
			requireError(t, res, 500, protocol.ErrorCodeInternal)
		case <-time.After(timeout):
			release()
			t.Fatal("still waiting: ", name)
		}
	}
	release()
	assert.True(t, s.signedIn(cookie))
	assert.Empty(t, s.allRevoked())
}

// The database accepts connections and does not answer. Every request looks for its login
// or for the password first, whatever its method, and so does the web socket.
func TestReading_DatabaseDoesNotAnswer_IsGivenUp(t *testing.T) {
	s := newSite(t, publicURL)
	cookie, _ := s.signIn()
	var line testutil.Line
	service := auth.New(store.New(line.Pool(t, s.pool, 2), testutil.NewRecorder(t)), publicURL, "1.2.3", s.clock)
	service.SetReadTimeout(50 * time.Millisecond)
	r := chi.NewRouter()
	service.Routes(r)
	s.handler = r

	line.Hold()
	defer line.Release()
	begun := time.Now()
	for path, body := range map[string]string{
		"/login": `{"password":"` + password + `"}`, "/logout": "", "/password": `{"currentPassword":"` + password + `","newPassword":"a-new-password"}`,
	} {
		answer := make(chan *httptest.ResponseRecorder, 1)
		go func() { answer <- s.send("POST", path, body, signedInWith(cookie)) }()
		requireError(t, testutil.Receive(t, path, answer), 500, protocol.ErrorCodeInternal)
	}
	assert.Less(t, time.Since(begun), 5*time.Second, "changes have a longer limit")
}

// failCommits makes the commit of everything that ends a login fail.
func (s *site) failCommits() {
	s.t.Helper()
	_, err := s.pool.Exec(s.t.Context(), `
		CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$;
		CREATE CONSTRAINT TRIGGER fail_at_commit AFTER DELETE ON web_session
			DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail()`)
	require.NoError(s.t, err)
}

// The database may have carried out a commit that failed for us, so the logins
// count as ended.
func TestWriting_UnknownOutcome_IsReported(t *testing.T) {
	s := newSite(t, publicURL)
	cookie, _ := s.signIn()
	_, other := s.signIn()
	s.failCommits()
	requireError(t, s.changePassword(password, "a-new-password", signedInWith(cookie)), 500, protocol.ErrorCodeInternal)
	assert.Equal(t, [][]string{{other}}, s.allRevoked())
}

func TestSameOrigin(t *testing.T) {
	for name, tc := range map[string]struct {
		publicURL string
		origin    []string
		same      bool
	}{
		"same":                    {"https://na.example", []string{"https://na.example"}, true},
		"upper case":              {"https://na.example", []string{"HTTPS://NA.Example"}, true},
		"upper case on our side":  {"HTTPS://NA.Example", []string{"https://na.example"}, true},
		"default port written":    {"https://na.example", []string{"https://na.example:443"}, true},
		"default port left out":   {"http://na.example:80", []string{"http://na.example"}, true},
		"other port on both":      {"http://na.example:8080", []string{"http://na.example:8080"}, true},
		"we are below a path":     {"https://na.example/nerve", []string{"https://na.example"}, true},
		"IPv6":                    {"http://[::1]:8080", []string{"http://[::1]:8080"}, true},
		"none":                    {"https://na.example", nil, false},
		"empty":                   {"https://na.example", []string{""}, false},
		"null":                    {"https://na.example", []string{"null"}, false},
		"http instead of https":   {"https://na.example", []string{"http://na.example"}, false},
		"the same port, but http": {"https://na.example", []string{"http://na.example:443"}, false},
		"other port":              {"https://na.example", []string{"https://na.example:8443"}, false},
		"port missing":            {"http://na.example:8080", []string{"http://na.example"}, false},
		"subdomain":               {"https://na.example", []string{"https://x.na.example"}, false},
		"longer name":             {"https://na.example", []string{"https://na.example.evil.example"}, false},
		"our name as user":        {"https://na.example", []string{"https://na.example@evil.example"}, false},
		"with a path":             {"https://na.example", []string{"https://na.example/"}, false},
		"our path":                {"https://na.example/nerve", []string{"https://na.example/nerve"}, false},
		"two headers":             {"https://na.example", []string{"https://na.example", "https://evil.example"}, false},
		"two in one":              {"https://na.example", []string{"https://na.example https://evil.example"}, false},
		"we have no valid URL":    {"nonsense", []string{"null"}, false},
	} {
		t.Run(name, func(t *testing.T) {
			service := auth.New(nil, tc.publicURL, "1.2.3", time.Now)
			passed := false
			next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { passed = true })
			h, forWebSocket := service.RequireSameOrigin(next), service.RequireSameOriginForWebSocket(next)
			for _, method := range []string{"POST", "PUT", "PATCH", "DELETE", "OPTIONS", "GET", "HEAD"} {
				r := httptest.NewRequest(method, "/", nil)
				r.Header["Origin"] = tc.origin
				assert.Equal(t, tc.same, service.SameOrigin(r), "SameOrigin looks at every method")

				passed = false
				res := httptest.NewRecorder()
				h.ServeHTTP(res, r)
				reads := method == "GET" || method == "HEAD"
				assert.Equal(t, tc.same || reads, passed, method)
				if !passed {
					requireError(t, res, 403, protocol.ErrorCodeOriginMismatch)
				}

				passed = false
				res = httptest.NewRecorder()
				forWebSocket.ServeHTTP(res, r)
				assert.Equal(t, tc.same, passed, "a web socket, which begins with GET, can do more than read")
				if !passed {
					requireError(t, res, 403, protocol.ErrorCodeOriginMismatch)
				}
			}
		})
	}
}

func TestLogin_FromAnotherWebsite_IsRefusedBeforeThePasswordIsChecked(t *testing.T) {
	s := newSite(t, publicURL)
	for range 10 {
		res := s.login("wrong", with("Origin", "https://evil.example"))
		requireError(t, res, 403, protocol.ErrorCodeOriginMismatch)
	}
	assert.Zero(t, s.auth.CountedFailures())
}

func TestDatabaseDown_IsNeitherUnauthorizedNorAFailure(t *testing.T) {
	s := newSite(t, publicURL)
	cookie, _ := s.signIn()
	s.pool.Close()
	// 401 would make the web page forget that the user is signed in.
	requireError(t, s.send("GET", "/me", "", signedInWith(cookie)), 500, protocol.ErrorCodeInternal)
	for range 6 {
		requireError(t, s.login(password), 500, protocol.ErrorCodeInternal)
	}
	assert.Zero(t, s.auth.CountedFailures())
	assert.Contains(t, s.log.String(), "closed pool")
}

func TestSecrets_AreNeitherLoggedNorStored(t *testing.T) {
	s := newSite(t, publicURL)
	const next, wrong = "the-new-password", "a-wrong-password"
	res := s.login(password)
	cookie, known := cookieOf(t, res), deviceOf(t, res)
	s.login(wrong, device(known))
	s.changePassword(wrong, next, signedInWith(cookie))
	require.Equal(t, http.StatusNoContent, s.changePassword(password, next, signedInWith(cookie)).Code)
	s.wait(2 * time.Hour)
	require.True(t, s.signedIn(cookie))
	s.send("POST", "/login", `{"password":"`+wrong+`","x":1}`)

	var stored string
	require.NoError(t, s.pool.QueryRow(t.Context(),
		`SELECT (SELECT string_agg(a::text, '') FROM account a) || (SELECT string_agg(w::text, '') FROM web_session w)`).Scan(&stored))
	require.Contains(t, stored, "$argon2id$")
	assert.Contains(t, stored, fmt.Sprintf("%x", ids.Hash(cookie.Value)))
	s.pool.Close()
	s.login(next)
	s.send("GET", "/me", "", signedInWith(cookie))

	require.NotEmpty(t, s.log.String())
	for _, secret := range []string{password, next, wrong, cookie.Value, fmt.Sprintf("%x", cookie.Value), known.Value, "argon2id"} {
		assert.NotContains(t, s.log.String(), secret)
		if secret != "argon2id" {
			assert.NotContains(t, stored, secret)
		}
	}
}

type line = map[string]any

// The owner of a server on the internet has to see who comes in. The lines have nothing
// but these fields, so no address either.
func TestLog_SaysWhoComesIn(t *testing.T) {
	s := newSite(t, publicURL)
	browser, id := s.signIn()
	_, other := s.signIn()
	assert.Equal(t, []line{
		{"level": "INFO", "msg": "a browser has signed in", "login": id},
		{"level": "INFO", "msg": "a browser has signed in", "login": other},
	}, s.log.Lines(t, "a browser has signed in"))

	require.Equal(t, http.StatusNoContent, s.changePassword(password, "a-new-password", signedInWith(browser)).Code)
	assert.Equal(t, []line{{"level": "INFO", "msg": "the password has been changed", "login": id, "logins_ended": 1.0}},
		s.log.Lines(t, "the password has been changed"))

	require.Equal(t, http.StatusNoContent, s.send("POST", "/logout", "", signedInWith(browser)).Code)
	requireError(t, s.send("POST", "/logout", "", signedInWith(browser)), 401, protocol.ErrorCodeUnauthorized)
	assert.Equal(t, []line{{"level": "INFO", "msg": "a browser has signed out", "login": id}},
		s.log.Lines(t, "a browser has signed out"))
	assert.Empty(t, s.log.Lines(t, "a sign-in is refused"))
}

func TestLog_WhatIsNotStored_IsNotSaid(t *testing.T) {
	s := newSite(t, publicURL)
	browser, _ := s.signIn()
	s.signIn()
	s.failCommits()
	requireError(t, s.login(password, signedInWith(browser)), 500, protocol.ErrorCodeInternal)
	requireError(t, s.changePassword(password, "a-new-password", signedInWith(browser)), 500, protocol.ErrorCodeInternal)
	requireError(t, s.send("POST", "/logout", "", signedInWith(browser)), 500, protocol.ErrorCodeInternal)
	assert.Len(t, s.log.Lines(t, "a browser has signed in"), 2)
	assert.Empty(t, s.log.Lines(t, "the password has been changed"))
	assert.Empty(t, s.log.Lines(t, "a browser has signed out"))
}

// Whoever guesses can do so all day. They must neither fill the log nor go unnoticed.
func TestLog_RefusedPasswords_AreLimitedAndCounted(t *testing.T) {
	another := func(n int) option { return from(fmt.Sprintf("203.0.%d.%d", n/256, n%256)) }
	guess := func(s *site, _ *http.Cookie, address option) *httptest.ResponseRecorder {
		return s.login("wrong", address)
	}
	change := func(s *site, browser *http.Cookie, address option) *httptest.ResponseRecorder {
		return s.changePassword("wrong", "a-new-password", signedInWith(browser), address)
	}
	for name, tc := range map[string]struct {
		attempt func(s *site, browser *http.Cookie, address option) *httptest.ResponseRecorder
		address func(n int) option
		want    line
	}{
		"wrong password": {guess, another, line{"msg": "a sign-in is refused", "reason": "password_incorrect"}},
		"too many attempts": {guess, func(int) option { return from("198.51.100.1") },
			line{"msg": "a sign-in is refused", "reason": "rate_limited"}},
		"wrong current password": {change, another,
			line{"msg": "a change of the password is refused", "reason": "password_incorrect"}},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, publicURL) // each its own, as the lines left out in one would count in the next
			browser, id := s.signIn()
			tc.want["level"] = "WARN"
			if name == "wrong current password" {
				tc.want["login"] = id
			}
			logged := func() []line {
				return slices.DeleteFunc(s.log.Lines(t, tc.want["msg"].(string)), func(l line) bool { return l["reason"] != tc.want["reason"] })
			}
			before, begun, refused := len(logged()), time.Now(), 0
			for n := 0; len(logged()) < before+3; n++ {
				require.Less(t, time.Since(begun), timeout, "no third line")
				if strings.Contains(tc.attempt(s, browser, tc.address(n)).Body.String(), tc.want["reason"].(string)) {
					refused++
				}
			}
			assert.GreaterOrEqual(t, time.Since(begun), 2*time.Second, "one line a second")
			counted := 0
			for _, l := range logged()[before:] {
				counted += 1 + int(l["not_logged"].(float64))
				delete(l, "not_logged")
				assert.Equal(t, tc.want, l)
			}
			assert.Equal(t, refused, counted, "none is missing")
		})
	}
}
