package webws_test

import (
	"context"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
	"github.com/open-nerve/nerveagents/server/internal/webws"
)

// refused returns the answer to a page that must not get a connection.
func (s *site) refused(login string) *http.Response {
	s.t.Helper()
	_, res, err := testutil.TryDialWeb(s.t, s.url, http.Header{"Login": {login}})
	require.Error(s.t, err)
	require.NotNil(s.t, res, "%v", err)
	return res
}

func (s *site) requireRefused(login string, status int, code protocol.ErrorCode) {
	s.t.Helper()
	res := s.refused(login)
	assert.Equal(s.t, status, res.StatusCode)
	body, err := io.ReadAll(res.Body)
	require.NoError(s.t, err)
	answer, err := protocol.Decode[protocol.ErrorBody]("ErrorBody", body)
	require.NoError(s.t, err)
	assert.Equal(s.t, code, answer.Error.Code)
}

func TestConnect_WithoutAValidLogin_IsRefused(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.requireRefused("", 401, protocol.ErrorCodeUnauthorized)
	// The login was still there when the request was let through.
	s.ended["a"] = true
	s.requireRefused("a", 401, protocol.ErrorCodeUnauthorized)
	assert.False(t, s.page().Closed())
}

func TestConnect_NobodyKnowsWhetherTheLoginIsValid(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.fault = errDatabase
	s.requireRefused("a", 500, protocol.ErrorCodeInternal) // 401 would make the page forget that the user is signed in
	s.logs(errDatabase.Error())
}

// The login ends just after it was looked up.
func TestConnect_TheLoginEndsMeanwhile_IsRefused(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.checking = func() { s.hub.CloseWebSessions([]string{"a"}) }
	s.requireRefused("a", 401, protocol.ErrorCodeUnauthorized)
}

func TestConnect_TheServerStopsMeanwhile_IsRefused(t *testing.T) {
	s := newSite(t, webws.Options{})
	stopped := make(chan error, 1)
	s.checking = func() {
		ctx, cancel := context.WithCancel(t.Context())
		cancel() // it cannot be over yet
		stopped <- s.hub.Close(ctx)
	}
	assert.Equal(t, 503, s.refused("owner").StatusCode)
	assert.ErrorIs(t, <-stopped, context.Canceled)
}

// It connects again by itself, like all the others. Nothing has gone wrong here.
func TestConnect_AllAreDisconnectedMeanwhile_IsRefused(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.checking = s.hub.DisconnectAll
	assert.Equal(t, 503, s.refused("owner").StatusCode)
	assert.NotContains(t, s.log.String(), "a request failed")
	s.set(func() { s.checking = nil })
	assert.False(t, s.page().Closed())
}

func TestKeepalive(t *testing.T) {
	s := newSite(t, webws.Options{KeepaliveInterval: 10 * time.Millisecond})
	page := s.page()
	for range 5 {
		assert.Equal(t, protocol.KeepalivePush{Type: "keepalive"}, testutil.Pushed[any](page))
	}
}

func TestPage_SendsWhatItMustNot_IsClosed(t *testing.T) {
	const maxMessage = 16 << 10
	subscribe := func(size int) string {
		const around = `{"type":"subscribe","sessionId":""}`
		return strings.Replace(around, `""`, `"`+strings.Repeat("x", size-len(around))+`"`, 1)
	}
	for name, tc := range map[string]struct {
		message string
		status  websocket.StatusCode
	}{
		"nothing":          {"", websocket.StatusPolicyViolation},
		"no JSON":          {"a secret title", websocket.StatusPolicyViolation},
		"unknown type":     {`{"type":"a secret title"}`, websocket.StatusPolicyViolation},
		"no session":       {`{"type":"subscribe"}`, websocket.StatusPolicyViolation},
		"more than it has": {`{"type":"unsubscribe","sessionId":"s1","a secret title":1}`, websocket.StatusPolicyViolation},
		"of the server":    {`{"type":"keepalive"}`, websocket.StatusPolicyViolation},
		"too long":         {subscribe(maxMessage + 1), websocket.StatusMessageTooBig},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, webws.Options{})
			page := s.page()
			page.SendRaw([]byte(tc.message))
			assert.Equal(t, tc.status, page.ExpectClosed())
			s.logs("the connection of a page has ended")
		})
	}

	s := newSite(t, webws.Options{})
	page := s.page()
	page.SendRaw([]byte(subscribe(maxMessage)))
	testutil.Pushed[protocol.SessionRemovedPush](page)

	conn, _, err := websocket.Dial(t.Context(), s.url, &websocket.DialOptions{HTTPHeader: http.Header{"Login": {"owner"}}})
	require.NoError(t, err)
	require.NoError(t, conn.Write(t.Context(), websocket.MessageBinary, []byte(subscribe(100))))
	_, _, err = conn.Read(t.Context())
	assert.Equal(t, websocket.StatusPolicyViolation, websocket.CloseStatus(err))
}

func TestPage_WatchesAtMost100Sessions(t *testing.T) {
	s := newSite(t, webws.Options{})
	ids := make([]string, 102)
	page := s.page()
	for i := range ids {
		ids[i] = "s" + strings.Repeat("x", i)
		s.add(ids[i], m1)
		if i < 100 {
			page.Subscribe(ids[i])
			testutil.Pushed[protocol.SubscribedPush](page)
		}
	}
	page.Subscribe(ids[0]) // counts once
	testutil.Pushed[protocol.SubscribedPush](page)
	page.Unsubscribe(ids[0])
	page.Subscribe(ids[100])
	testutil.Pushed[protocol.SubscribedPush](page)
	assert.Len(t, s.hub.Watched(m1), 100)

	page.Subscribe(ids[101])
	assert.Equal(t, websocket.StatusPolicyViolation, page.ExpectClosed())
	assert.Empty(t, page.Left())
}

func TestSubscribe_ItCannotBeFoundOut_ClosesTheConnection(t *testing.T) {
	s := newSite(t, webws.Options{CheckTimeout: 300 * time.Millisecond})
	s.add("s1", m1)
	page, other := s.page(), s.page()
	s.write("s1", func(*session) { // for too long
		page.Subscribe("s1")
		assert.Equal(t, websocket.StatusTryAgainLater, page.ExpectClosed())
	})
	s.logs(context.DeadlineExceeded.Error())

	page = s.page()
	s.set(func() { s.fault = errDatabase })
	page.Subscribe("s1")
	assert.Equal(t, websocket.StatusTryAgainLater, page.ExpectClosed())
	s.logs(errDatabase.Error())
	s.hub.Publish(push.Event{Message: machineRemoved("m3")})
	testutil.Pushed[protocol.MachineRemovedPush](other)
	assert.Empty(t, s.watched())
}

// A session that takes its time does not hold up what else there is for the page.
func TestSubscribe_WaitsForTheSession_TheRestGoesOn(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	page := s.page()
	s.write("s1", func(*session) {
		page.Subscribe("s1")
		s.hub.Publish(push.Event{Message: machineRemoved("m3")})
		testutil.Pushed[protocol.MachineRemovedPush](page)
	})
	testutil.Pushed[protocol.SubscribedPush](page)
}

func TestSlowPage_IsClosed_AndNobodyWaitsForIt(t *testing.T) {
	for name, tc := range map[string]struct {
		event push.Event
		fit   int // so many can wait
	}{
		"many messages": {approval("s1", 1), 2048},                         // of less than 1 MiB together
		"many bytes":    {record("s1", 1, strings.Repeat("x", 1<<20)), 15}, // of a little more than 1 MiB each
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, webws.Options{WriteTimeout: time.Hour, KeepaliveInterval: time.Hour})
			s.add("s1", m1)
			s.add("s2", m1)
			slow, other := s.slowPage(), s.page()
			slow.Subscribe("s1")
			testutil.Pushed[protocol.SubscribedPush](slow)
			other.Subscribe("s2")
			testutil.Pushed[protocol.SubscribedPush](other)
			publish := func(count int) {
				t.Helper()
				published := make(chan struct{})
				go func() {
					defer close(published)
					for range count {
						s.hub.Publish(tc.event, approval("s2", 1))
						testutil.Pushed[protocol.ApprovalPush](other)
					}
				}()
				testutil.Receive(t, "the end of publishing", published)
			}
			s.network.Lock()
			publish(tc.fit)
			s.network.Unlock()
			for range tc.fit {
				require.Equal(t, tc.event.Message, testutil.Pushed[any](slow))
			}

			s.network.Lock()
			publish(tc.fit + 2) // one is on its way, and one is too many
			slow.ExpectClosed()
			assert.False(t, other.Closed())
			s.network.Unlock()
			s.logs("too slow")
			assert.Empty(t, other.Left())
		})
	}
}

// Text while it is being written must not take the place of what is needed.
func TestSlowPage_LiveContentLeavesHalfOfTheQueue(t *testing.T) {
	for name, tc := range map[string]struct {
		text   string
		most   int // that can wait, together with one that is on its way
		events int // that have room beside that
	}{
		"many messages": {"text", 1025, 1023},
		"many bytes":    {strings.Repeat("x", 1<<20), 8, 1023}, // of a little more than 1 MiB each
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, webws.Options{WriteTimeout: time.Hour, KeepaliveInterval: time.Hour})
			s.add("s1", m1)
			page := s.slowPage()
			page.Subscribe("s1")
			testutil.Pushed[protocol.SubscribedPush](page)
			s.network.Lock()
			for range tc.most + 10 {
				s.hub.PublishLive(delta("s1", tc.text))
			}
			for range tc.events {
				s.approve("s1")
			}
			s.network.Unlock()
			for i := range tc.events {
				require.Equal(t, approval("s1", i+1).Message, testutil.Pushed[protocol.ApprovalPush](page))
			}
			live := len(page.Left())
			assert.LessOrEqual(t, live, tc.most)
			assert.GreaterOrEqual(t, live, tc.most-1)
			// It is taken again now.
			s.hub.PublishLive(delta("s1", "the end"))
			for range live {
				testutil.Pushed[protocol.LivePush](page)
			}
			assert.Equal(t, *delta("s1", "the end"), testutil.Pushed[protocol.LivePush](page))
		})
	}
}

func TestPage_TakesNothing_IsNoticed(t *testing.T) {
	s := newSite(t, webws.Options{KeepaliveInterval: 10 * time.Millisecond, WriteTimeout: 300 * time.Millisecond})
	s.add("s1", m1)
	page := s.slowPage()
	page.Subscribe("s1")
	testutil.Pushed[protocol.SubscribedPush](page)
	s.watched()
	s.network.Lock() // nobody publishes anything, the keepalive is enough
	page.ExpectClosed()
	s.network.Unlock()
	s.waitWatched(watch{m1, "s1", false})
}

func TestPage_EndsTheConnectionItself(t *testing.T) {
	s := newSite(t, webws.Options{})
	conn, _, err := websocket.Dial(t.Context(), s.url, &websocket.DialOptions{HTTPHeader: http.Header{"Login": {"owner"}}})
	require.NoError(t, err)
	require.NoError(t, conn.Close(websocket.StatusNormalClosure, "a secret title"))
	s.logs("closed by the page with status 1000")
}

func TestSlowPage_HistoryCannotLoseTheLatestRevision(t *testing.T) {
	s := newSite(t, webws.Options{WriteTimeout: time.Hour, KeepaliveInterval: time.Hour})
	s.add("s1", m1)
	slow := testutil.DialWeb(t, s.slowURL+"?view=2", http.Header{"Login": {"owner"}})
	slow.Subscribe("s1")
	snapshot := testutil.Pushed[protocol.SubscribedPushV2](slow)
	send := func(i int) {
		s.hub.Publish(push.Event{SessionID: "s1", Message: protocol.TimelineChangedPush{
			Type: "timeline_changed", View: 2, SessionID: "s1", Epoch: snapshot.Epoch, Revision: protocol.Revision(strconv.Itoa(i)),
		}})
	}
	s.network.Lock()
	for i := 1; i <= 2048; i++ {
		send(i)
	}
	s.network.Unlock()
	for i := 1; i <= 2048; i++ {
		require.Equal(t, protocol.Revision(strconv.Itoa(i)), testutil.Pushed[protocol.TimelineChangedPush](slow).Revision)
	}
	s.network.Lock()
	for i := 2049; i <= 4098; i++ {
		send(i)
	}
	slow.ExpectClosed()
	s.network.Unlock()
	s.logs("too slow")
}
