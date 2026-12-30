//go:build integration

package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const password = "initial-secret"

func newApp(t *testing.T, publicURL string) *App {
	t.Helper()
	// Nothing answers there, and only the health check says so.
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1})
	return appUsingRedis(t, publicURL, client)
}

func appUsingRedis(t *testing.T, publicURL string, client *redis.Client) *App {
	t.Helper()
	t.Cleanup(func() { _ = client.Close() })
	a, err := New(t.Context(), Deps{
		Config:  config.Config{PublicURL: publicURL, InitialPassword: password},
		Pool:    testutil.NewDB(t),
		Redis:   client,
		Version: "1.2.3",
		Now:     time.Now,
	})
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, a.Close(context.Background())) })
	return a
}

func send(h http.Handler, method, path, body string, headers ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	for _, header := range headers {
		name, value, _ := strings.Cut(header, ": ")
		r.Header.Set(name, value)
	}
	res := httptest.NewRecorder()
	h.ServeHTTP(res, r)
	return res
}

func requireError(t *testing.T, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	assert.Equal(t, "application/json", res.Header().Get("Content-Type"))
	body, err := protocol.Decode[protocol.ErrorBody]("ErrorBody", res.Body.Bytes())
	require.NoError(t, err)
	assert.Equal(t, code, body.Error.Code)
}

func TestApp_EverythingIsBelowThePathOfThePublicURL(t *testing.T) {
	testutil.CaptureLog(t)
	h := newApp(t, "https://example.com/nerve").Handler()

	login := send(h, "POST", "/nerve/api/login", `{"password":"`+password+`"}`, "Origin: https://example.com")
	require.Equal(t, http.StatusOK, login.Code, login.Body.String())
	require.NoError(t, protocol.Validate("Me", login.Body.Bytes()))
	cookie, _, _ := strings.Cut(login.Header().Get("Set-Cookie"), ";")
	assert.Equal(t, http.StatusOK, send(h, "GET", "/nerve/api/me", "", "Cookie: "+cookie).Code)

	for _, path := range []string{"/", "/api", "/api/me", "/nerve", "/nerve/", "/nerve/me", "/nerve/api", "/nerve/api/", "/nerve/api/other", "/nerve/nerve/api/me", "/nervex/api/me", "/NERVE/api/me"} {
		requireError(t, send(h, "GET", path, "", "Cookie: "+cookie), 404, protocol.ErrorCodeInvalidRequest)
	}
	requireError(t, send(h, "GET", "/nerve/api/login", ""), 405, protocol.ErrorCodeInvalidRequest)

	for _, path := range []string{"/healthz", "/nerve/healthz"} {
		res := send(h, "GET", path, "")
		assert.Equal(t, http.StatusOK, res.Code, "it does its work without redis")
		assert.JSONEq(t, `{"status":"degraded","version":"1.2.3","components":{"database":"ok","redis":"down"}}`, res.Body.String())
	}
}

func TestApp_WithoutAPath(t *testing.T) {
	testutil.CaptureLog(t)
	h := newApp(t, "https://na.example").Handler()
	requireError(t, send(h, "GET", "/api/me", ""), 401, protocol.ErrorCodeUnauthorized)
	requireError(t, send(h, "GET", "/nerve/api/me", ""), 404, protocol.ErrorCodeInvalidRequest)
	assert.Equal(t, http.StatusOK, send(h, "GET", "/healthz", "").Code)

	body := `{"password":"` + password + `"}`
	requireError(t, send(h, "POST", "/api/login", body), 403, protocol.ErrorCodeOriginMismatch)
	requireError(t, send(h, "POST", "/api/login", body, "Origin: https://evil.example"), 403, protocol.ErrorCodeOriginMismatch)
	requireError(t, send(h, "POST", "/api/logout", "", "Origin: https://evil.example"), 403, protocol.ErrorCodeOriginMismatch)
	assert.Equal(t, http.StatusOK, send(h, "POST", "/api/login", body, "Origin: https://na.example").Code)
}

// Whatever later parts of the server add for the web page needs a login and, to
// change something, the right origin. What they add for edge programs does not.
func TestRouter_GuardsTheRoutesOfTheWebPageOnly(t *testing.T) {
	logged := testutil.CaptureLog(t)
	a := newApp(t, "https://na.example")
	ok := func(w http.ResponseWriter, r *http.Request) { httpx.WriteJSON(w, 200, auth.WebSessionID(r.Context())) }
	h := newRouter(routing{
		around: a.track, reads: time.Minute, health: http.NotFound, account: a.auth, pages: http.NotFoundHandler(),
		webRoutes: func(r chi.Router) {
			r.Get("/things", ok)
			r.Post("/things", ok)
			r.Get("/broken", func(http.ResponseWriter, *http.Request) { panic("my secret") })
		},
		edgeRoutes: func(r chi.Router) { r.Post("/edge/things", ok) },
	})

	const origin = "https://na.example"
	assert.Equal(t, http.StatusOK, send(h, "POST", "/api/edge/things", "").Code)
	assert.Equal(t, http.StatusOK, send(h, "POST", "/api/edge/things", "", "Origin: null").Code)

	requireError(t, send(h, "GET", "/api/things", ""), 401, protocol.ErrorCodeUnauthorized)
	requireError(t, send(h, "POST", "/api/things", "", "Origin: "+origin), 401, protocol.ErrorCodeUnauthorized)

	login := send(h, "POST", "/api/login", `{"password":"`+password+`"}`, "Origin: "+origin)
	require.Equal(t, http.StatusOK, login.Code)
	cookie, _, _ := strings.Cut(login.Header().Get("Set-Cookie"), ";")
	assert.Equal(t, http.StatusOK, send(h, "GET", "/api/things", "", "Cookie: "+cookie).Code)
	assert.Equal(t, http.StatusOK, send(h, "POST", "/api/things", "", "Cookie: "+cookie, "Origin: "+origin).Code)
	requireError(t, send(h, "POST", "/api/things", "", "Cookie: "+cookie), 403, protocol.ErrorCodeOriginMismatch)
	requireError(t, send(h, "DELETE", "/api/things", "", "Cookie: "+cookie), 405, protocol.ErrorCodeInvalidRequest)

	requireError(t, send(h, "GET", "/api/broken", "", "Cookie: "+cookie), 500, protocol.ErrorCodeInternal)
	assert.Contains(t, logged.String(), "app_integration_test.go")
	assert.NotContains(t, logged.String(), "my secret")
}

// A route that somebody adds in the wrong place would be open to everybody.
func TestApp_EveryRouteOfTheWebPageNeedsALogin(t *testing.T) {
	testutil.CaptureLog(t)
	h := newApp(t, "https://na.example").Handler()
	var checked []string
	err := chi.Walk(h.(chi.Routes), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if !strings.HasPrefix(route, "/api/") || strings.HasPrefix(route, "/api/edge/") {
			return nil
		}
		path := regexp.MustCompile(`\{[^}]*\}|\*`).ReplaceAllString(route, "x")
		res := send(h, method, path, "", "Origin: https://na.example")
		if method+" "+route == "POST /api/login" {
			assert.Equal(t, http.StatusBadRequest, res.Code)
		} else {
			assert.Equal(t, http.StatusUnauthorized, res.Code, "%s %s", method, route)
		}
		checked = append(checked, method+" "+route)
		return nil
	})
	require.NoError(t, err)
	assert.Subset(t, checked, []string{
		"POST /api/login", "POST /api/logout", "GET /api/me", "POST /api/password",
		"GET /api/enroll-codes", "POST /api/enroll-codes", "DELETE /api/enroll-codes/{id}",
		"GET /api/machines", "GET /api/machines/{id}", "PATCH /api/machines/{id}", "DELETE /api/machines/{id}",
		"GET /api/machines/{id}/projects", "POST /api/machines/{id}/projects",
		"GET /api/projects/{id}", "PATCH /api/projects/{id}", "DELETE /api/projects/{id}", "GET /api/projects/{id}/options",
		"GET /api/projects/{id}/sessions", "POST /api/projects/{id}/sessions",
		"GET /api/sessions/{id}", "PATCH /api/sessions/{id}", "DELETE /api/sessions/{id}", "GET /api/sessions/{id}/records",
		"POST /api/sessions/{id}/prompt", "POST /api/sessions/{id}/cancel", "POST /api/sessions/{id}/options",
		"POST /api/sessions/{id}/approvals/{approvalId}/answer", "GET /api/ws",
	})
}

func TestApp_MachineJoinsWithACodeFromThePage(t *testing.T) {
	testutil.CaptureLog(t)
	h := newApp(t, "https://example.com/nerve").Handler()
	const origin = "Origin: https://example.com"
	login := send(h, "POST", "/nerve/api/login", `{"password":"`+password+`"}`, origin)
	require.Equal(t, http.StatusOK, login.Code)
	name, _, _ := strings.Cut(login.Header().Get("Set-Cookie"), ";")
	cookie := "Cookie: " + name

	res := send(h, "POST", "/nerve/api/enroll-codes", "", cookie, origin)
	require.Equal(t, http.StatusCreated, res.Code, res.Body.String())
	created, err := protocol.Decode[protocol.CreatedEnrollCode]("CreatedEnrollCode", res.Body.Bytes())
	require.NoError(t, err)
	assert.Contains(t, created.InstallCommand, "--server='https://example.com/nerve' ")

	// The edge program sends neither a cookie nor an origin.
	res = send(h, "POST", "/nerve/api/edge/enroll",
		`{"code":"`+created.Code+`","hostname":"build-box","platform":"linux","arch":"x64"}`)
	require.Equal(t, http.StatusCreated, res.Code, res.Body.String())
	require.NoError(t, protocol.Validate("EnrollResponse", res.Body.Bytes()))

	res = send(h, "GET", "/nerve/api/machines", "", cookie)
	require.Equal(t, http.StatusOK, res.Code)
	list, err := protocol.Decode[protocol.MachineList]("MachineList", res.Body.Bytes())
	require.NoError(t, err)
	require.Len(t, list.Items, 1)
	assert.Equal(t, "build-box", list.Items[0].Name)
	assert.Equal(t, protocol.MachineStateOffline, list.Items[0].Status)

	// A project needs a machine that is online, which none is yet.
	projects := "/nerve/api/machines/" + list.Items[0].ID + "/projects"
	res = send(h, "GET", projects, "", cookie)
	require.Equal(t, http.StatusOK, res.Code)
	assert.JSONEq(t, `{"items":[]}`, res.Body.String())
	requireError(t, send(h, "POST", projects, `{"path":"/a"}`, cookie, origin), 400, protocol.ErrorCodeInvalidRequest)
	requireError(t, send(h, "POST", projects, `{"path":"/a"}`, cookie, origin, "Idempotency-Key: k"), 409, protocol.ErrorCodeMachineOffline)
	requireError(t, send(h, "GET", "/nerve/api/sessions/x/records", "", cookie), 404, protocol.ErrorCodeSessionNotFound)
}

func TestNew_WeakInitialPassword_IsReportedAsSuch(t *testing.T) {
	_, err := New(t.Context(), Deps{
		Config: config.Config{PublicURL: "https://na.example", InitialPassword: "too-short"},
		Pool:   testutil.NewDB(t), Version: "1.2.3", Now: time.Now,
	})
	var weak *apierr.Error
	require.ErrorAs(t, err, &weak)
	assert.Equal(t, protocol.ErrorCodePasswordTooWeak, weak.Code)
}

type pingRefusal string

func (e pingRefusal) Error() string                             { return string(e) }
func (pingRefusal) RedisError()                                 {}
func (pingRefusal) DialHook(next redis.DialHook) redis.DialHook { return next }
func (pingRefusal) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
func (e pingRefusal) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if cmd.Name() == "ping" {
			return e
		}
		return next(ctx, cmd)
	}
}

func TestApp_HealthRedisDoesNotQuoteTheReply(t *testing.T) {
	log := testutil.CaptureLog(t)
	marker := rand.Text()
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1})
	client.AddHook(pingRefusal("ERR " + marker))
	h := appUsingRedis(t, "https://na.example", client).Handler()
	res := send(h, "GET", "/healthz", "")
	require.Equal(t, http.StatusOK, res.Code)
	require.Contains(t, res.Body.String(), `"redis":"down"`)
	lines := log.Lines(t, "health check failed")
	require.Len(t, lines, 1)
	require.False(t, strings.Contains(fmt.Sprint(lines)+res.Body.String(), marker))
	require.Equal(t, "refused by redis: ERR", lines[0]["error"])
}

func (c *center) historyWatch(b *testutil.Browser, id string) (*testutil.WebClient, protocol.SubscribedPushV2) {
	c.t.Helper()
	page := testutil.DialWeb(c.t, c.url("/ws?view=2"), b.Header())
	page.Subscribe(id)
	got := testutil.Pushed[protocol.SubscribedPushV2](page)
	require.Equal(c.t, id, got.Session.ID)
	require.Equal(c.t, 2, got.View)
	require.NotEmpty(c.t, got.Epoch)
	return page, got
}

func TestApp_HistoryCurrentConnectionOnly(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	old := b.Connect()
	current := testutil.DialWeb(t, c.url("/ws?view=2"), b.Header())
	m.connect()
	m.settle(protocol.CommandsState{})
	path := "/machines/" + m.id
	status := &protocol.MachineStatus{
		Type: "machine_status", OS: protocol.MachineOS{Platform: "linux", Arch: "x64", Hostname: "builder"},
		Agents: []protocol.AgentStatus{{Kind: "codex", Installed: true, Version: ptr("0.179.0")}},
	}
	reader := protocol.ToolReaderCapability{Driver: "codex", Version: "0.179.0", Format: 1, ItemType: "commandExecution", Runtime: "input", History: "input_output"}
	check := func(online, capable bool) {
		t.Helper()
		legacy := testutil.Pushed[protocol.MachinePush](old)
		modern := testutil.Pushed[protocol.MachinePush](current)
		assert.Equal(t, online, modern.Machine.Status == protocol.MachineStateOnline)
		assert.NotContains(t, string(encode(t, legacy)), "toolReaders")
		for _, path := range []string{path, "/machines"} {
			assert.NotContains(t, b.Send("GET", path, "").Body.String(), "toolReaders")
			text := b.Send("GET", path+"?view=2", "").Body.String()
			assert.Equal(t, capable, strings.Contains(text, "toolReaders"))
			assert.NotContains(t, text, "commandExecution")
		}
		visible := string(encode(t, modern))
		assert.Equal(t, capable, strings.Contains(visible, "toolReaders"))
		assert.NotContains(t, visible, "commandExecution")
		if capable {
			assert.Contains(t, visible, `"kind":"command"`)
		}
	}
	check(true, false)
	status.ToolReaders = []protocol.ToolReaderCapability{reader}
	m.Send(status)
	check(true, true)
	status.Agents[0].SignedIn = ptr(false)
	m.Send(status)
	check(true, false)
	status.Agents[0].SignedIn = ptr(true)
	status.ToolReaders = []protocol.ToolReaderCapability{reader, reader}
	m.Send(status)
	check(true, false)
	status.ToolReaders = []protocol.ToolReaderCapability{reader}
	status.Agents[0].Version = ptr("0.180.0")
	m.Send(status)
	check(true, false)
	status.Agents[0].Version = ptr("0.179.0")
	status.Agents[0].VerifiedVersion = ptr("0.180.0")
	m.Send(status)
	check(true, false)
	status.Agents[0].VerifiedVersion = ptr("0.179.0")
	m.Send(status)
	check(true, true)
	m.disconnect()
	check(false, false)
	m.connect()
	check(true, false)
	m.Send(status)
	check(true, true)
	// A direct replacement does not go offline. Its old connection's
	// reader announcement must disappear before the first new report.
	previous := m.EdgeClient
	m.connect()
	previous.ExpectClosed()
	check(true, false)
	m.Send(status)
	check(true, true)
	status.ToolReaders = nil
	m.Send(status)
	check(true, false)
	assert.Empty(t, m.Unexpected())
}

func TestApp_HistoryClaimAndEpoch(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	id := m.addSession(b)
	base := "/sessions/" + id
	turn, prompted := m.prompt(b, id)
	m.done(prompted, protocol.PromptResult{NativeSessionID: "native"})
	c.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", turn)
	enabled := record(t, 1, turn, "tool_tracking", protocol.ToolTrackingBody{Mode: "enabled"})
	enabled.EventID = ptr("tracking")
	request := record(t, 2, turn, "approval_requested", protocol.ApprovalRequestedBody{
		ApprovalID: "same", ToolKind: "execute", Title: "ask", Detail: protocol.ApprovalDetail{},
		Options: []protocol.ApprovalOption{{OptionID: "yes", Kind: "allow_once", Label: "Yes"}},
	})
	request.EventID = ptr("ask")
	m.reported(id, enabled, request)
	// Both snapshots expose the same row, turn and revision. The command, too,
	// survives the restart in the saved idempotency answers.
	c.Execute("UPDATE session SET revision=8 WHERE id=$1", id)
	page, snapshot := c.historyWatch(b, id)
	require.Equal(t, protocol.Revision("8"), snapshot.Revision)
	testutil.Expect[*protocol.Watch](m.EdgeClient)
	path := base + "/approvals/same/answer"
	req := protocol.AnswerApprovalRequestV2{View: 2, Epoch: snapshot.Epoch, ExpectedTurnID: turn, OptionID: "yes"}
	post := func(req protocol.AnswerApprovalRequestV2, key string) *httptest.ResponseRecorder {
		return b.Send("POST", path+"?view=2", string(encode(t, req)), testutil.WithKey(key))
	}
	// Old JSON decoders take the last value. Even a valid epoch in
	// last place must not authorize an ambiguous request or consume its key.
	body := string(encode(t, req))
	for _, duplicate := range []string{
		`{"epoch":"stale",` + body[1:],
		body[:len(body)-1] + `,"epoch":"stale"}`,
		`{"\u0065poch":"stale",` + body[1:],
		`{"view":1,` + body[1:],
		`{"expectedTurnId":"different",` + body[1:],
	} {
		testutil.RequireError(t, b.Send("POST", path+"?view=2", duplicate, testutil.WithKey("answer")), 400, protocol.ErrorCodeInvalidRequest)
	}
	bad := req
	bad.Epoch = "stale"
	testutil.RequireError(t, post(bad, "answer"), 400, protocol.ErrorCodeInvalidRequest)
	bad = req
	bad.ExpectedTurnID = "different"
	testutil.RequireError(t, post(bad, "wrong-turn"), 409, protocol.ErrorCodeApprovalNotPending)
	got := post(req, "answer")
	require.Equal(t, http.StatusAccepted, got.Code)
	claim := testutil.Decode[protocol.AnswerApprovalResponseV2](t, got)
	cmd, _ := command[protocol.AnswerApprovalParams](m, "answer_approval")
	assert.Equal(t, protocol.AnswerApprovalResponseV2{View: 2, Epoch: snapshot.Epoch, ClaimedRevision: "9", CommandID: protocol.ToolIdentifier(cmd)}, claim)
	assert.Equal(t, 9, c.Number("SELECT revision FROM approval"))
	wait := func(rev protocol.Revision) {
		t.Helper()
		for {
			switch p := testutil.Pushed[any](page).(type) {
			case protocol.TimelineChangedPush:
				require.Equal(t, snapshot.Epoch, p.Epoch)
				require.Equal(t, rev, p.Revision)
				return
			case protocol.CommandPush, protocol.TurnPush, protocol.SessionPush:
			default:
				t.Fatalf("unexpected message type %T", p)
			}
		}
	}
	pending := func(epoch protocol.ToolIdentifier) protocol.ApprovalRow {
		t.Helper()
		pendingPage := testutil.Decode[protocol.PendingPage](t, b.Send("GET", base+"/approvals/pending?view=2&epoch="+string(epoch), ""))
		require.Len(t, pendingPage.Records, 1)
		card := pendingPage.Records[0]
		require.NotNil(t, card.SegmentID)
		return card
	}
	wait("9")
	assert.Equal(t, ptr(claim.CommandID), pending(req.Epoch).AnswerCommandID)
	testutil.RequireError(t, post(req, "other"), 409, protocol.ErrorCodeApprovalNotPending)
	m.Send(&protocol.CommandResult{Type: "command_result", CommandID: cmd, Error: &protocol.ErrorDetail{Code: "command_undelivered", Message: "not delivered"}})
	testutil.Expect[*protocol.CommandResultAck](m.EdgeClient)
	wait("10")
	released := pending(req.Epoch)
	assert.Nil(t, released.AnswerCommandID)
	assert.Equal(t, protocol.Revision("10"), released.Revision)
	assert.Equal(t, 10, c.Number("SELECT revision FROM approval WHERE answer_command_id IS NULL"))
	assert.Equal(t, claim, testutil.Decode[protocol.AnswerApprovalResponseV2](t, post(req, "answer")))
	testutil.RequireError(t, b.Send("POST", path, `{"optionId":"yes"}`, testutil.WithKey("answer")), 400, protocol.ErrorCodeInvalidRequest)
	assert.Equal(t, 1, c.Number("SELECT count(*) FROM command WHERE kind='answer_approval'"))
	// Delay the HTTP answer, miss both individual pushes, read only the
	// final state, then look at the original receipt. The newer claim
	// must not be confused with the previous release at revision 10.
	held := b.Sending("POST", path+"?view=2", string(encode(t, req)), testutil.WithKey("held"))
	later, _ := command[protocol.AnswerApprovalParams](m, "answer_approval")
	m.Send(&protocol.CommandResult{Type: "command_result", CommandID: later, Error: &protocol.ErrorDetail{Code: "command_undelivered", Message: "not delivered"}})
	testutil.Expect[*protocol.CommandResultAck](m.EdgeClient)
	latest := pending(req.Epoch)
	assert.Nil(t, latest.AnswerCommandID)
	assert.Equal(t, protocol.Revision("12"), latest.Revision)
	response := testutil.Decode[protocol.AnswerApprovalResponseV2](t, testutil.Receive(t, "held receipt", held))
	assert.Equal(t, protocol.PositiveLong("11"), response.ClaimedRevision)
	assert.Equal(t, protocol.ToolIdentifier(later), response.CommandID)
	assert.Equal(t, claim, testutil.Decode[protocol.AnswerApprovalResponseV2](t, post(req, "answer")))
	assert.Equal(t, response, testutil.Decode[protocol.AnswerApprovalResponseV2](t, post(req, "held")))
	c.stop()
	c.Execute("UPDATE session SET revision=8 WHERE id=$1", id)
	c.Execute("UPDATE approval SET revision=8")
	c.Execute("UPDATE tool_segment SET revision=8")
	c.start()
	m.connect()
	_, after := c.historyWatch(b, id)
	testutil.Expect[*protocol.Watch](m.EdgeClient)
	assert.NotEqual(t, snapshot.Epoch, after.Epoch)
	assert.Equal(t, snapshot.Revision, after.Revision)
	testutil.RequireError(t, post(req, "answer"), 400, protocol.ErrorCodeInvalidRequest)
	testutil.RequireError(t, post(req, "fresh"), 400, protocol.ErrorCodeInvalidRequest)
	req.Epoch = after.Epoch
	testutil.RequireError(t, post(req, "answer"), 400, protocol.ErrorCodeInvalidRequest)
	require.Equal(t, http.StatusAccepted, post(req, "fresh").Code)
	next, _ := command[protocol.AnswerApprovalParams](m, "answer_approval")
	require.NotEqual(t, cmd, next)
	assert.Equal(t, 3, c.Number("SELECT count(*) FROM command WHERE kind='answer_approval'"))
}

func TestApp_HistoryCommandsRequireTheSubscribedView(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	base := "/sessions/" + session
	_, sub := c.historyWatch(b, session)
	testutil.Expect[*protocol.Watch](m.EdgeClient)
	q := `?view=2`
	req := protocol.PromptRequestV2{View: 2, Epoch: sub.Epoch, Text: "test", ExpectedOptions: protocol.ChosenOptions{}}
	send := func(query string, body any) *httptest.ResponseRecorder {
		return b.Send("POST", base+"/prompt"+query, string(encode(t, body)), testutil.WithKey("check-view"))
	}
	bad := req
	bad.Epoch = "outside"
	testutil.RequireError(t, send(q, bad), 400, protocol.ErrorCodeInvalidRequest)
	bad = req
	bad.View = 1
	testutil.RequireError(t, send(q, bad), 400, protocol.ErrorCodeInvalidRequest)
	testutil.RequireError(t, send(q, protocol.PromptRequest{Text: "x"}), 400, protocol.ErrorCodeInvalidRequest)
	for _, query := range []string{"?view=1", "?view=2&view=2", "?epoch=x", "?view=2&epoch=x", "?view=02"} {
		testutil.RequireError(t, send(query, req), 400, protocol.ErrorCodeInvalidRequest)
	}
	assert.Equal(t, 0, c.Number("SELECT count(*) FROM turn"))
	option := protocol.SetOptionRequestV2{View: 2, Epoch: "outside", Option: "mode", Value: "ask"}
	testutil.RequireError(t, b.Send("POST", base+"/options"+q, string(encode(t, option))), 400, protocol.ErrorCodeInvalidRequest)
	option.Epoch = sub.Epoch
	chosen := testutil.Decode[protocol.Session](t, b.Send("POST", base+"/options"+q, string(encode(t, option))))
	require.Equal(t, ptr("ask"), chosen.ChosenOptions.Mode)
	req.ExpectedOptions = chosen.ChosenOptions
	result := testutil.Decode[protocol.PromptResponse](t, send(q, req))
	cmd, _ := command[protocol.PromptParams](m, "prompt")
	m.done(cmd, protocol.PromptResult{NativeSessionID: "native"})
	require.Equal(t, cmd, result.CommandID)
	assert.Equal(t, result, testutil.Decode[protocol.PromptResponse](t, send(q, req)))
	// Exactly the same body is invalid without a view. A collision in
	// the idempotency fingerprint would replay a successful response.
	testutil.RequireError(t, send("", req), 400, protocol.ErrorCodeInvalidRequest)
	testutil.RequireError(t, b.Send("POST", base+"/prompt", "view=2\n"+string(encode(t, req)), testutil.WithKey("check-view")), 400, protocol.ErrorCodeInvalidRequest)
	cancel := protocol.CancelRequestV2{View: 2, Epoch: "outside", ExpectedTurnID: result.TurnID}
	pause := func() *httptest.ResponseRecorder { return b.Send("POST", base+"/cancel"+q, string(encode(t, cancel))) }
	testutil.RequireError(t, pause(), 400, protocol.ErrorCodeInvalidRequest)
	cancel.Epoch = sub.Epoch
	cancel.ExpectedTurnID = "different"
	testutil.RequireError(t, pause(), 409, protocol.ErrorCodeNoTurnInProgress)
	cancel.ExpectedTurnID = result.TurnID
	require.Equal(t, http.StatusAccepted, pause().Code)
	_, params := command[protocol.CancelParams](m, "cancel")
	assert.Equal(t, result.TurnID, params.TurnID)
}

// V04 identityInput: the same row and revision in a restored database now
// refer to another call. Neither an old cursor nor the old login can read it.
func TestApp_HistoryReusedPositions(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	id := m.addSession(b)
	m.disconnect()
	base := "/sessions/" + id
	c.Execute(`UPDATE session SET revision=8 WHERE id=$1`, id)
	c.Execute(`INSERT INTO turn(id,session_id,number,status,started_at,ended_at,tool_mode,revision)
 VALUES ('turn1',$1,1,'completed',now(),now(),'enabled',8)`, id)
	c.Execute(`INSERT INTO record(id,session_id,turn_id,kind,body,body_size,at,revision) OVERRIDING SYSTEM VALUE
 VALUES (10,$1,'turn1','tool_call','{}',2,now(),8)`, id)
	c.Execute(`INSERT INTO tool_scope(session_id,turn_id,scope_id,thread_id) VALUES ($1,'turn1','phase','thread')`, id)
	c.Execute(`INSERT INTO tool_scope_turn(session_id,turn_id,scope_id,thread_id,native_turn_id) VALUES ($1,'turn1','phase','thread','step')`, id)
	c.Execute(`INSERT INTO tool_segment(segment_id,session_id,turn_id,calls,revision) VALUES (10,$1,'turn1',1,8)`, id)
	c.Execute(`INSERT INTO tool_call(record_id,session_id,turn_id,segment_id,call_key,action,status,runtime,history,driver,format,
 binding_version,scope_id,ref_state,thread_id,native_turn_id,item_id,item_type,last_seq,revision)
 VALUES (10,$1,'turn1',10,'A','read_file','succeeded','input','input_output','codex',1,2,'phase','confirmed','thread','step','entry','commandExecution',1,8)`, id)
	page, snap := c.historyWatch(b, id)
	check := func(snapshot protocol.SubscribedPushV2, key string) protocol.ToolOverview {
		t.Helper()
		require.Equal(t, protocol.Revision("8"), snapshot.Revision)
		response := b.Send("GET", base+"/segments/10/records?view=2&around=10&epoch="+string(snapshot.Epoch), "")
		got := testutil.Decode[protocol.SegmentPage](t, response)
		require.Len(t, got.Records, 1)
		require.Equal(t, protocol.PositiveLong("10"), got.Records[0].RecordID)
		var body protocol.ToolOverview
		require.NoError(t, json.Unmarshal(got.Records[0].Body, &body))
		assert.Equal(t, protocol.ToolIdentifier(key), body.CallKey)
		assert.Equal(t, ptr(protocol.ReaderKindCommand), body.Reader)
		assert.NotContains(t, response.Body.String(), "commandExecution")
		assert.NotContains(t, response.Body.String(), "thread")
		assert.Equal(t, snapshot.Revision, got.Revision)
		assert.Equal(t, snapshot.Epoch, got.Epoch)
		return body
	}
	// Reconnecting must make this exact same stored row readable without
	// starting a new turn, fetching any detail or rewriting history.
	row := check(snap, "A")
	require.Equal(t, protocol.ToolOverviewAvailability("available"), row.Availability)
	require.NotNil(t, row.Reader)
	require.Empty(t, m.connect())
	testutil.Expect[*protocol.Watch](m.EdgeClient)
	nextMachine := func(readable bool) {
		t.Helper()
		machine := testutil.Pushed[protocol.MachinePush](page).Machine
		var matches bool
		for _, capability := range machine.ToolReaders {
			if capability.Kind == *row.Reader && capability.History == row.Summary.History {
				matches = true
			}
		}
		assert.Equal(t, readable, matches)
		assert.Equal(t, row, check(snap, "A"))
	}
	nextMachine(false)
	m.Send(&protocol.MachineStatus{
		Type: "machine_status", OS: protocol.MachineOS{Platform: "linux", Arch: "x64", Hostname: "builder"},
		Agents:      []protocol.AgentStatus{{Kind: "codex", Installed: true, Version: ptr("0.179.0")}},
		ToolReaders: []protocol.ToolReaderCapability{{Driver: "codex", Version: "0.179.0", Format: 1, ItemType: "commandExecution", Runtime: "input_output", History: "input_output"}},
	})
	nextMachine(true)
	m.disconnect()
	nextMachine(false)
	assert.Empty(t, m.Unexpected())
	assert.Equal(t, 1, c.Number("SELECT count(*) FROM turn"))
	c.stop()
	page.ExpectClosed()
	c.Execute("UPDATE tool_call SET call_key='B' WHERE record_id=10")
	c.start()
	now, after := c.historyWatch(b, id)
	assert.NotEqual(t, snap.Epoch, after.Epoch)
	for _, path := range []string{"/records?view=2&around=10", "/segments/10/records?view=2&around=10", "/timeline/changes?view=2&after=7&upper=8", "/approvals/pending?view=2"} {
		testutil.RequireError(t, b.Send("GET", base+path+"&epoch="+string(snap.Epoch), ""), 400, protocol.ErrorCodeInvalidRequest)
	}
	check(after, "B")
	legacy := c.watch(b, id)
	require.Equal(t, http.StatusNoContent, b.Send("POST", "/logout", "").Code)
	legacy.ExpectClosed()
	now.ExpectClosed()
	assert.Equal(t, http.StatusUnauthorized, b.Send("GET", base+"/records?view=2", "").Code)
	b = c.signIn()
	legacy = c.watch(b, id)
	now, newLogin := c.historyWatch(b, id)
	assert.Equal(t, newLogin.Epoch, after.Epoch)
	require.Equal(t, http.StatusNoContent, b.Send("DELETE", base, "").Code)
	for _, p := range []*testutil.WebClient{legacy, now} {
		assert.Equal(t, id, testutil.Pushed[protocol.SessionRemovedPush](p).SessionID)
	}
	testutil.RequireError(t, b.Send("GET", base+"/records?view=2", ""), 404, protocol.ErrorCodeSessionNotFound)
}
