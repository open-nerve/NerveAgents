//go:build integration

package app

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

type reading struct {
	*center
	browser       *testutil.Browser
	m             *machine
	session, turn string
	path, body    string
}

func detailCall(t *testing.T, seq int, turn, key, status string) protocol.DurableRecord {
	row := record(t, seq, turn, "tool_call", protocol.ToolCallBody{
		CallKey: protocol.ToolIdentifier(key),
		Ref:     &protocol.ToolRef{Driver: "codex", Format: 1, State: "confirmed", ScopeID: "phase", ThreadID: ptr(protocol.ToolIdentifier("thread")), NativeTurnID: ptr(protocol.ToolIdentifier("native")), ItemID: ptr(protocol.ToolIdentifier("item")), ItemType: ptr(protocol.ToolItemType("commandExecution")), BindingVersion: 1},
		Summary: protocol.ToolSummary{Action: "run_command", Status: protocol.ToolStatus(status), Runtime: "input_output", History: "input_output"},
	})
	row.EventID = ptr(fmt.Sprintf("event_%d", seq))
	return row
}

func readingSite(t *testing.T, status string) *reading {
	t.Helper()
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	m.settle(protocol.CommandsState{})
	m.Send(&protocol.MachineStatus{
		Type: "machine_status", OS: protocol.MachineOS{Platform: "linux", Arch: "x64", Hostname: "box"},
		Agents:      []protocol.AgentStatus{{Kind: "codex", Installed: true, SignedIn: ptr(true), Version: ptr("0.179.0")}},
		ToolReaders: []protocol.ToolReaderCapability{{Driver: "codex", Format: 1, Version: "0.179.0", ItemType: "commandExecution", Runtime: "input_output", History: "input_output"}},
	})
	session := m.addSession(b)
	turn, cmd := m.prompt(b, session)
	c.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", turn)
	m.done(cmd, protocol.PromptResult{NativeSessionID: "thread"})
	first := record(t, 1, turn, "tool_tracking", protocol.ToolTrackingBody{Mode: "enabled"})
	first.EventID = ptr("event_1")
	scope := record(t, 2, turn, "tool_scope", protocol.ToolScopeBody{ScopeID: "phase", ThreadID: "thread", TurnIDs: []protocol.ToolIdentifier{"native"}})
	scope.EventID = ptr("event_2")
	m.reported(session, first, scope, detailCall(t, 3, turn, "call", status))
	path := "/sessions/" + session
	view := testutil.Decode[protocol.HistoryPage](t, b.Send("GET", path+"/records?view=2", ""))
	body := fmt.Sprintf(`{"view":2,"epoch":"%s"}`, view.Epoch)
	return &reading{c, b, m, session, turn, path + "/tools/call/detail", body}
}

func (s *reading) post(ctx context.Context, path, body string, alter func(http.Header)) *httptest.ResponseRecorder {
	req := httptest.NewRequestWithContext(ctx, http.MethodPost, base+"/api"+path, strings.NewReader(body))
	req.Header = s.browser.Header()
	req.Header.Set("Content-Type", "application/json")
	if alter != nil {
		alter(req.Header)
	}
	w := httptest.NewRecorder()
	s.running().app.Handler().ServeHTTP(w, req)
	assert.Equal(s.t, "no-store", w.Header().Get("Cache-Control"))
	return w
}

func (s *reading) ask(ctx context.Context) (*protocol.ToolDetailRead, <-chan *httptest.ResponseRecorder) {
	sent := make(chan *httptest.ResponseRecorder, 1)
	go func() { sent <- s.post(ctx, s.path, s.body, nil) }()
	return testutil.Expect[*protocol.ToolDetailRead](s.m.EdgeClient), sent
}

const detailMarker = "only-visible-in-asking-page"

func detailReply(read *protocol.ToolDetailRead) *protocol.ToolDetailResult {
	return &protocol.ToolDetailResult{
		Type: "tool_detail_result", RequestID: read.RequestID, SessionID: read.SessionID, TurnID: read.TurnID,
		CallKey: read.CallKey, BindingVersion: read.BindingVersion, OK: true,
		Detail: &protocol.ToolDetail{Source: protocol.ToolDetailSource(read.Phase), CapturedAt: "2026-12-30T00:00:00.000Z", NativeCoverage: "unknown",
			Blocks: []protocol.ToolContentBlock{{Kind: "output", State: "present", Text: ptr(detailMarker)}}},
	}
}

func TestToolDetail_OnePageNoReplayNoBusinessWrite(t *testing.T) {
	s := readingSite(t, "succeeded")
	page := s.watch(s.browser, s.session)
	testutil.Expect[*protocol.Watch](s.m.EdgeClient)
	commands, keys := s.Number("SELECT count(*) FROM command"), s.Number("SELECT count(*) FROM idempotency_key")
	read, answered := s.ask(t.Context())
	assert.Equal(t, s.session, string(read.SessionID))
	assert.Equal(t, s.turn, string(read.TurnID))
	assert.Equal(t, s.m.id, string(read.MachineID))
	assert.Equal(t, protocol.ToolDetailReadPhaseHistory, read.Phase)
	assert.Equal(t, "native", string(*read.Ref.NativeTurnID))
	reply := detailReply(read)
	s.m.Send(reply)
	s.m.Send(reply)
	res := testutil.Receive(t, "detail", answered)
	require.Equal(t, 200, res.Code)
	require.NoError(t, protocol.Validate("ToolDetailResponse", res.Body.Bytes()))
	assert.True(t, strings.Contains(res.Body.String(), detailMarker))
	for _, key := range []string{"thread", "itemId", "requestId", "nativeTurnId", "bindingVersion", "machineId", "cwd"} {
		assert.False(t, strings.Contains(res.Body.String(), key))
	}
	// A second read must travel to the machine again.
	second, answer := s.ask(t.Context())
	require.NotEqual(t, read.RequestID, second.RequestID)
	s.m.Send(reply)
	s.m.Send(&protocol.ToolDetailResult{Type: "tool_detail_result", RequestID: second.RequestID, SessionID: second.SessionID,
		TurnID: second.TurnID, CallKey: second.CallKey, BindingVersion: second.BindingVersion, Reason: ptr(protocol.ToolReadFailureNotFound)})
	got := testutil.Receive(t, "second", answer)
	assert.False(t, strings.Contains(got.Body.String(), detailMarker))
	assert.Equal(t, ptr(protocol.ToolReadFailureNotFound), testutil.Decode[protocol.ToolDetailResponse](t, got).Reason)
	assert.Equal(t, commands, s.Number("SELECT count(*) FROM command"))
	assert.Equal(t, keys, s.Number("SELECT count(*) FROM idempotency_key"))
	assert.Zero(t, s.Number("SELECT count(*) FROM command c WHERE to_jsonb(c)::text LIKE $1", "%"+detailMarker+"%"))
	assert.Zero(t, s.Number("SELECT count(*) FROM idempotency_key WHERE position($1::bytea IN body)>0", []byte(detailMarker)))
	assert.False(t, strings.Contains(s.log.String(), detailMarker))
	s.m.Send(&protocol.SessionInfo{Type: "session_info", SessionID: s.session, Title: ptr("sync")})
	assert.Equal(t, s.session, testutil.Pushed[protocol.SessionPush](page).Session.ID)
	assert.Empty(t, page.Left())
}

func TestToolDetail_RejectBeforeSending(t *testing.T) {
	s := readingSite(t, "succeeded")
	cases := []struct {
		path, body string
		alter      func(http.Header)
		status     int
	}{
		{s.path, s.body, func(h http.Header) { h.Set("Origin", "https://outside.example") }, 403},
		{s.path, s.body, func(h http.Header) { h.Del("Cookie") }, 401},
		{s.path, s.body[:len(s.body)-1] + `,"view":2}`, nil, 400},
		{s.path, s.body[:len(s.body)-1] + `,"threadId":"native"}`, nil, 400},
		{s.path, s.body[:len(s.body)-1] + strings.Repeat(" ", 20000) + "}", nil, 413},
		{s.path, `{"view":2,"epoch":"stale"}`, nil, 400},
		{s.path + "?machineId=m", s.body, nil, 400},
		{strings.Replace(s.path, s.session, ids.New(), 1), s.body, nil, 404},
		{strings.Replace(s.path, "/call/", "/wrong/", 1), s.body, nil, 404},
	}
	for i, sample := range cases {
		res := s.post(t.Context(), sample.path, sample.body, sample.alter)
		assert.Equal(t, sample.status, res.Code, "case %d", i)
	}
	marker := record(t, 4, s.turn, "tool_tracking", protocol.ToolTrackingBody{Mode: "incomplete"})
	marker.EventID = ptr("event_4")
	s.m.reported(s.session, marker)
	assert.Empty(t, s.m.Unexpected())
	s.m.disconnect()
	res := s.post(t.Context(), s.path, s.body, nil)
	assert.Equal(t, ptr(protocol.ToolReadFailureOffline), testutil.Decode[protocol.ToolDetailResponse](t, res).Reason)
}

func (s *reading) failure(answer <-chan *httptest.ResponseRecorder, want protocol.ToolReadFailure) {
	s.t.Helper()
	res := testutil.Receive(s.t, "read refusal", answer)
	require.Equal(s.t, 200, res.Code)
	got := testutil.Decode[protocol.ToolDetailResponse](s.t, res)
	assert.Equal(s.t, ptr(want), got.Reason)
	assert.False(s.t, got.OK)
	assert.Nil(s.t, got.Detail)
	assert.False(s.t, strings.Contains(res.Body.String(), detailMarker))
}

func (s *reading) cancelled(read *protocol.ToolDetailRead) {
	s.t.Helper()
	cancel := testutil.Expect[*protocol.ToolDetailCancel](s.m.EdgeClient)
	assert.Equal(s.t, read.RequestID, cancel.RequestID)
	assert.Equal(s.t, read.CallKey, cancel.CallKey)
	assert.Equal(s.t, read.BindingVersion, cancel.BindingVersion)
	assert.Equal(s.t, read.SessionID, cancel.SessionID)
	assert.Equal(s.t, read.TurnID, cancel.TurnID)
}

func TestToolDetail_ConcurrentAndCancelled(t *testing.T) {
	for _, when := range []string{"caller", "deadline", "sign out", "replacement", "disconnect", "stop", "remove machine", "remove session", "remove project"} {
		t.Run(when, func(t *testing.T) {
			s := readingSite(t, "running")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if when == "deadline" {
				var end context.CancelFunc
				ctx, end = context.WithTimeout(ctx, time.Second)
				defer end()
			}
			read, answer := s.ask(ctx)
			assert.Equal(t, protocol.ToolDetailReadPhaseRuntime, read.Phase)
			switch when {
			case "caller":
				second, other := s.ask(t.Context())
				require.NotEqual(t, read.RequestID, second.RequestID)
				busy := s.post(t.Context(), s.path, s.body, nil)
				assert.Equal(t, ptr(protocol.ToolReadFailureBusy), testutil.Decode[protocol.ToolDetailResponse](t, busy).Reason)
				cancel()
				s.failure(answer, "cancelled")
				s.cancelled(read)
				s.m.Send(detailReply(read))
				testutil.MustWait(t, other)
				s.m.Send(detailReply(second))
				res := testutil.Receive(t, "second", other)
				assert.True(t, testutil.Decode[protocol.ToolDetailResponse](t, res).OK)
			case "deadline":
				require.LessOrEqual(t, read.RemainingMs, 1000)
				s.failure(answer, "timeout")
				s.cancelled(read)
			case "sign out":
				require.Equal(t, http.StatusNoContent, s.browser.Send("POST", "/logout", "").Code)
				s.failure(answer, "cancelled")
				s.cancelled(read)
			case "replacement":
				s.m.connect()
				s.failure(answer, "offline")
				s.m.Send(detailReply(read))
				unavailable := s.post(t.Context(), s.path, s.body, nil)
				assert.Equal(t, ptr(protocol.ToolReadFailureUnsupported), testutil.Decode[protocol.ToolDetailResponse](t, unavailable).Reason)
				assert.Empty(t, s.m.Unexpected())
			case "disconnect":
				s.m.disconnect()
				s.failure(answer, "offline")
			case "stop":
				s.stop()
				s.failure(answer, "cancelled")
			case "remove machine":
				require.Equal(t, http.StatusNoContent, s.browser.Send("DELETE", "/machines/"+s.m.id, "").Code)
				s.failure(answer, "offline")
			case "remove session", "remove project":
				path := "/sessions/" + s.session
				if when == "remove project" {
					path = "/projects/" + string(read.ProjectID)
				}
				require.Equal(t, http.StatusNoContent, s.browser.Send("DELETE", path, "").Code)
				s.failure(answer, "deleted")
				s.cancelled(read)
			}
		})
	}
}

func TestToolDetail_BindingAndPhaseInterruptPendingRead(t *testing.T) {
	for _, when := range []string{"conflict", "finished", "ambiguous changes", "broken reply", "large reply"} {
		t.Run(when, func(t *testing.T) {
			s := readingSite(t, "running")
			read, answer := s.ask(t.Context())
			switch when {
			case "conflict":
				// Both calls have the same native identity. Even one surviving native
				// history entry cannot be assigned to either invocation.
				s.m.reported(s.session, detailCall(t, 4, s.turn, "other", "succeeded"))
				s.failure(answer, "ambiguous")
				s.cancelled(read)
				s.m.Send(detailReply(read))
				assert.Equal(t, 2, s.Number("SELECT count(*) FROM tool_call WHERE ref_state='conflict'"))
				for _, key := range []string{"call", "other"} {
					path := strings.Replace(s.path, "/call/", "/"+key+"/", 1)
					res := s.post(t.Context(), path, s.body, nil)
					assert.Equal(t, ptr(protocol.ToolReadFailureAmbiguous), testutil.Decode[protocol.ToolDetailResponse](t, res).Reason)
				}
			case "finished":
				update := detailCall(t, 4, s.turn, "call", "succeeded")
				update.Kind = "tool_update"
				s.m.reported(s.session, update)
				s.failure(answer, "finished")
				s.cancelled(read)
				s.m.Send(detailReply(read))
			case "ambiguous changes":
				update := detailCall(t, 4, s.turn, "call", "failed")
				update.Kind = "tool_update"
				s.reportChangedTarget(t, update)
				s.failure(answer, "ambiguous")
				s.cancelled(read)
			case "broken reply", "large reply":
				frame := fmt.Sprintf(`{"type":"tool_detail_result","ok":true,"detail":false,"sessionId":"%s","turnId":"%s","requestId":"%s","callKey":"%s","bindingVersion":%d}`, read.SessionID, read.TurnID, read.RequestID, read.CallKey, read.BindingVersion)
				if when == "large reply" {
					frame += strings.Repeat(" ", 256<<10)
				}
				s.m.SendRaw([]byte(frame))
				s.failure(answer, "unavailable")
				// A subsequent request on the same connection still works.
				retry, more := s.ask(t.Context())
				s.m.Send(detailReply(retry))
				assert.True(t, testutil.Decode[protocol.ToolDetailResponse](t, testutil.Receive(t, "retry", more)).OK)
			}
			assert.False(t, strings.Contains(s.log.String(), detailMarker))
		})
	}
}

func (s *reading) reportChangedTarget(t *testing.T, update protocol.DurableRecord) {
	t.Helper()
	body, err := protocol.Decode[protocol.ToolCallBody]("ToolCallBody", update.Body)
	require.NoError(t, err)
	body.Ref.BindingVersion++
	body.Ref.ItemID = ptr(protocol.ToolIdentifier("changed"))
	update.Body = encode(t, body)
	s.m.reported(s.session, update)
}

// The query after the reply must check again even when no server callback
// could have informed it of the change.
func TestToolDetail_PostReadChecks(t *testing.T) {
	for _, when := range []string{"sign out", "remove", "project", "machine", "version", "completed", "capability", "disconnect"} {
		t.Run(when, func(t *testing.T) {
			s := readingSite(t, "running")
			read, answer := s.ask(t.Context())
			s.line.Hold()
			defer s.line.Release()
			s.m.Send(detailReply(read))
			testutil.WaitRunning(t, "internal/sessions.(*Details).authorize", "internal/auth.(*Service).SessionValid")
			switch when {
			case "sign out":
				s.Execute("DELETE FROM web_session")
			case "remove":
				s.Execute("UPDATE session SET removed_at=now() WHERE id=$1", s.session)
			case "project":
				s.Execute("UPDATE project SET path='/changed' WHERE id=$1", string(read.ProjectID))
			case "machine":
				s.Execute("UPDATE machine SET credential_hash=''::bytea WHERE id=$1", s.m.id)
			case "version":
				s.Execute("UPDATE tool_call SET binding_version=2 WHERE call_key='call'")
			case "completed":
				s.Execute("UPDATE tool_call SET status='failed' WHERE call_key='call'")
			case "capability":
				s.Execute("UPDATE tool_call SET runtime='unsupported' WHERE call_key='call'")
			case "disconnect":
				s.running().app.gateway.Disconnect(s.m.id)
			}
			s.line.Release()
			res := testutil.Receive(t, "recheck", answer)
			assert.False(t, strings.Contains(res.Body.String(), detailMarker))
			if when == "sign out" {
				assert.Equal(t, http.StatusUnauthorized, res.Code)
			} else {
				assert.False(t, testutil.Decode[protocol.ToolDetailResponse](t, res).OK)
			}
		})
	}
}

// Hold the request just after the login middleware, then just after the
// registry insertion. Neither ordering may let a revoked login send a read.
func TestToolDetail_RevokeAroundRegistration(t *testing.T) {
	for _, when := range []string{"before", "after"} {
		t.Run(when, func(t *testing.T) {
			s := readingSite(t, "running")
			reader, writer := io.Pipe()
			defer func() { _ = reader.Close() }()
			defer func() { _ = writer.Close() }()
			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, base+"/api"+s.path, reader)
			req.Header = s.browser.Header()
			req.Header.Set("Content-Type", "application/json")
			done := make(chan *httptest.ResponseRecorder, 1)
			handler := s.running().app.Handler()
			go func() {
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, req)
				done <- w
			}()
			testutil.WaitRunning(t, "internal/sessions.(*Service).handleToolDetail", "internal/httpx.readUpTo")
			submit := func() {
				_, err := io.WriteString(writer, s.body)
				require.NoError(t, err)
				require.NoError(t, writer.Close())
			}
			if when == "after" {
				release := s.Lock("LOCK TABLE tool_call IN ACCESS EXCLUSIVE MODE")
				defer release()
				submit()
				s.WaitForBlocked(1)
			}
			require.Equal(t, http.StatusNoContent, s.browser.Send("POST", "/logout", "").Code)
			if when == "before" {
				submit()
				res := testutil.Receive(t, "expired login", done)
				require.Equal(t, http.StatusUnauthorized, res.Code)
				require.Equal(t, "no-store", res.Header().Get("Cache-Control"))
			} else {
				s.failure(done, "cancelled")
			}
			assert.Empty(t, s.m.Unexpected())
		})
	}
}

func TestToolDetail_HistoryRequiresItsOwnEvidence(t *testing.T) {
	s := readingSite(t, "running")
	read, answer := s.ask(t.Context())
	reply := detailReply(read)
	reply.Detail.Source = "history"
	s.m.Send(reply)
	res := testutil.Receive(t, "now finished", answer)
	require.True(t, testutil.Decode[protocol.ToolDetailResponse](t, res).OK)
	s.Execute("UPDATE tool_call SET history='unsupported' WHERE call_key='call'")
	read, answer = s.ask(t.Context())
	reply = detailReply(read)
	reply.Detail.Source = "history"
	s.m.Send(reply)
	s.failure(answer, "unsupported")
}

func TestToolDetail_ConflictingReplyHeaderHasNoRecipient(t *testing.T) {
	s := readingSite(t, "running")
	read, answer := s.ask(t.Context())
	body, err := protocol.Marshal(detailReply(read))
	require.NoError(t, err)
	bad := append([]byte(`{"requestId":"other",`), body[1:]...)
	s.m.SendRaw(bad)
	s.m.Send(&protocol.ToolDetailResult{Type: "tool_detail_result", RequestID: read.RequestID, SessionID: read.SessionID,
		TurnID: read.TurnID, CallKey: read.CallKey, BindingVersion: read.BindingVersion, Reason: ptr(protocol.ToolReadFailureNotFound)})
	s.failure(answer, "not_found")
	assert.False(t, strings.Contains(s.log.String(), detailMarker))
}

func TestToolDetail_QueuedReadsWaitForControlAndSkipCancelled(t *testing.T) {
	s := readingSite(t, "running")
	g := s.running().app.gateway
	s.network.Lock()
	release := sync.OnceFunc(s.network.Unlock)
	defer release()
	send := func(m protocol.CenterToEdge) { require.NoError(t, g.Send(s.m.id, m)) }
	send(&protocol.RecordsAck{Type: "records_ack", SessionID: s.session, AckedSeq: 3})
	testutil.WaitRunning(t, "internal/edgegw.(*conn).writeText", "internal/testutil.heldConn.Write")
	first, second := make(chan *httptest.ResponseRecorder, 1), make(chan *httptest.ResponseRecorder, 1)
	submit := func(ctx context.Context, ch chan *httptest.ResponseRecorder) {
		go func() { ch <- s.post(ctx, s.path, s.body, nil) }()
		testutil.WaitRunning(t, "internal/edgegw.(*Detail).Wait")
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	submit(ctx, first)
	cancel()
	s.failure(first, "cancelled")
	submit(t.Context(), second)
	send(&protocol.Command{Type: "command", CommandID: "approval", Kind: protocol.CommandKindAnswerApproval, Params: encode(t, protocol.AnswerApprovalParams{SessionID: s.session, ApprovalID: "approval", OptionID: "allow"})})
	send(&protocol.RecordsAck{Type: "records_ack", SessionID: s.session, AckedSeq: 4})
	release()
	assert.Equal(t, 3, testutil.Expect[*protocol.RecordsAck](s.m.EdgeClient).AckedSeq)
	assert.Equal(t, "approval", testutil.Expect[*protocol.Command](s.m.EdgeClient).CommandID)
	assert.Equal(t, 4, testutil.Expect[*protocol.RecordsAck](s.m.EdgeClient).AckedSeq)
	read := testutil.Expect[*protocol.ToolDetailRead](s.m.EdgeClient)
	s.m.Send(detailReply(read))
	assert.True(t, testutil.Decode[protocol.ToolDetailResponse](t, testutil.Receive(t, "second", second)).OK)
	assert.Empty(t, s.m.Unexpected())
}

type detailDeadlines struct {
	*httptest.ResponseRecorder
	read, write time.Time
}

func (w *detailDeadlines) SetReadDeadline(t time.Time) error  { w.read = t; return nil }
func (w *detailDeadlines) SetWriteDeadline(t time.Time) error { w.write = t; return nil }

func TestToolDetail_SlowClientCannotHoldReadSlots(t *testing.T) {
	w := &detailDeadlines{ResponseRecorder: httptest.NewRecorder()}
	r := chi.NewRouter()
	r.Use(limitReads(time.Minute))
	begin := time.Now()
	r.Post("/detail", func(_ http.ResponseWriter, req *http.Request) {
		end, ok := req.Context().Deadline()
		require.True(t, ok)
		assert.WithinRange(t, end, begin.Add(10*time.Second), time.Now().Add(10*time.Second))
		assert.Equal(t, end, w.read)
		// Leave a short window to report an expired query without letting a
		// stalled receiver keep the original pending read alive indefinitely.
		assert.Equal(t, end.Add(time.Second), w.write)
	})
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/detail", nil))
	assert.Equal(t, http.StatusOK, w.Code)
	assert.True(t, w.read.IsZero())
	assert.True(t, w.write.IsZero())
}
