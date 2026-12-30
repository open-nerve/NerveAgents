package webws_test

import (
	"fmt"
	"net/http"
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

// What is pushed as soon as the session is free again comes after the answer, and
// is not missed.
func TestSubscribe_TheAnswerHasTheSession_AndThenComesWhatHappens(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1).answered = func() { s.hub.Publish(approval("s1", 1)) }
	page := s.page()
	page.Subscribe("s1")
	assert.Equal(t, subscribed("s1", 0), testutil.Pushed[any](page))
	assert.Equal(t, approval("s1", 1).Message, testutil.Pushed[any](page))
	assert.Equal(t, []watch{{m1, "s1", true}}, s.watched())
}

func TestSubscribe_NoSuchSession(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1).gone = true
	page := s.page()
	for _, id := range []string{"s1", "s2"} {
		page.Subscribe(id)
		assert.Equal(t, sessionRemoved(id), testutil.Pushed[any](page))
	}
	assert.Empty(t, s.watched())
}

func TestSubscribe_RejectsMalformedIdentityBeforeLookup(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s2", m1)
	page := s.page()
	page.Subscribe("s2\u0000")
	assert.Equal(t, websocket.StatusPolicyViolation, page.ExpectClosed())
	assert.Empty(t, page.Left())
	assert.Empty(t, s.watched())
}

func TestSubscribe_Twice_AnswersAgainAndCountsOnce(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	page := s.page()
	page.Subscribe("s1")
	assert.Equal(t, subscribed("s1", 0), testutil.Pushed[any](page))
	s.approve("s1")
	page.Subscribe("s1")
	assert.Equal(t, approval("s1", 1).Message, testutil.Pushed[any](page))
	assert.Equal(t, subscribed("s1", 1), testutil.Pushed[any](page))
	s.approve("s1")
	assert.Equal(t, approval("s1", 2).Message, testutil.Pushed[any](page), "once")

	page.Unsubscribe("s1")
	page.Unsubscribe("s1")
	page.Unsubscribe("s2") // was never subscribed to
	s.waitWatched(watch{m1, "s1", true}, watch{m1, "s1", false})
	s.approve("s1")
	s.hub.Publish(push.Event{Message: sessionPush("s2", 0)})
	assert.Equal(t, sessionPush("s2", 0), testutil.Pushed[any](page))
}

func TestPublish_ReachesThePagesThatItIsFor_InOrder(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	s.add("s2", m1)
	first, second, none := s.page(), s.page(), s.page()
	first.Subscribe("s1")
	testutil.Pushed[protocol.SubscribedPush](first)
	second.Subscribe("s2")
	testutil.Pushed[protocol.SubscribedPush](second)

	var forFirst, forSecond, forNone []any
	for i := 1; i <= 50; i++ {
		all := sessionPush("s3", i)
		if i%2 == 0 {
			s.hub.Publish(push.Event{Message: all}, approval("s1", i), approval("s2", i), approval("s3", i))
		} else {
			s.hub.Publish(push.Event{Message: all})
			s.hub.Publish(approval("s1", i))
			s.hub.Publish(approval("s2", i), approval("s3", i))
		}
		s.hub.PublishLive(delta("s1", fmt.Sprint(i)))
		s.hub.PublishLive(delta("s3", fmt.Sprint(i)))
		forFirst = append(forFirst, all, approval("s1", i).Message, *delta("s1", fmt.Sprint(i)))
		forSecond = append(forSecond, all, approval("s2", i).Message)
		forNone = append(forNone, all)
	}
	for page, expected := range map[*testutil.WebClient][]any{first: forFirst, second: forSecond, none: forNone} {
		for _, m := range expected {
			require.Equal(t, m, testutil.Pushed[any](page))
		}
	}
	s.hub.Publish(push.Event{Message: machineRemoved("m3")})
	for _, page := range []*testutil.WebClient{first, second, none} {
		assert.Equal(t, machineRemoved("m3"), testutil.Pushed[any](page), "and nothing else before it")
	}
}

// A machine that was away brings what it has kept in batches of up to 500 records.
// Each of them is one transaction and one Publish, which is faster than any page.
func TestPublish_TwoLargeBatches_ReachAPageThatReads(t *testing.T) {
	s := newSite(t, webws.Options{KeepaliveInterval: time.Hour})
	s.add("s1", m1)
	pages := make([]*testutil.WebClient, 5)
	for i := range pages {
		pages[i] = s.page()
		pages[i].Subscribe("s1")
		testutil.Pushed[protocol.SubscribedPush](pages[i])
	}
	text := strings.Repeat("a secret text ", 70) // about 1 KiB
	var batches [2][]push.Event
	for i := range 1000 {
		batches[i/500] = append(batches[i/500], record("s1", i+1, text))
	}
	s.hub.Publish(batches[0]...)
	s.hub.Publish(batches[1]...)
	for _, page := range pages {
		for i := range 1000 {
			require.Equal(t, record("s1", i+1, text).Message, testutil.Pushed[any](page))
		}
	}
	s.approve("s1")
	for _, page := range pages {
		assert.Equal(t, approval("s1", 1).Message, testutil.Pushed[any](page), "it is still connected")
	}
}

func TestSessionRemoved_EndsTheSubscriptions(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	page, other := s.page(), s.page()
	page.Subscribe("s1")
	testutil.Pushed[protocol.SubscribedPush](page)
	s.watched()

	s.remove("s1")
	assert.Equal(t, sessionRemoved("s1"), testutil.Pushed[any](page))
	assert.Equal(t, sessionRemoved("s1"), testutil.Pushed[any](other), "for its list")
	assert.Equal(t, []watch{{m1, "s1", false}}, s.watched())
	assert.Empty(t, s.hub.Watched(m1))

	page.Unsubscribe("s1") // did not know yet
	page.Subscribe("s1")
	assert.Equal(t, sessionRemoved("s1"), testutil.Pushed[any](page), "once so far")
	assert.Empty(t, s.watched())
}

// A machine takes its sessions with it, without an event for each.
func TestMachineRemoved_EndsTheSubscriptionsOfItsSessions(t *testing.T) {
	s := newSite(t, webws.Options{})
	for _, id := range []string{"s1", "s2"} {
		s.add(id, m1)
	}
	s.add("s3", m2)
	first, second, none := s.page(), s.page(), s.page()
	for _, id := range []string{"s1", "s2", "s3"} {
		first.Subscribe(id)
		testutil.Pushed[protocol.SubscribedPush](first)
	}
	second.Subscribe("s1")
	testutil.Pushed[protocol.SubscribedPush](second)
	s.watched()

	s.hub.Publish(push.Event{Message: machineRemoved(m1)})
	assert.ElementsMatch(t, []any{sessionRemoved("s1"), sessionRemoved("s2")},
		[]any{testutil.Pushed[any](first), testutil.Pushed[any](first)})
	assert.Equal(t, sessionRemoved("s1"), testutil.Pushed[any](second))
	for _, page := range []*testutil.WebClient{first, second, none} {
		assert.Equal(t, machineRemoved(m1), testutil.Pushed[any](page))
	}
	assert.ElementsMatch(t, []watch{{m1, "s1", false}, {m1, "s2", false}}, s.watched())
	assert.Empty(t, s.hub.Watched(m1))
	assert.Equal(t, []string{"s3"}, s.hub.Watched(m2))
	s.approve("s3")
	assert.Equal(t, approval("s3", 1).Message, testutil.Pushed[any](first))
}

func TestWatch_OnForEveryPage_OffAfterTheLast(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	first, second, third := s.page(), s.page(), s.page()
	for _, page := range []*testutil.WebClient{first, second, third} {
		page.Subscribe("s1")
		testutil.Pushed[protocol.SubscribedPush](page)
		assert.Equal(t, []watch{{m1, "s1", true}}, s.watched())
	}
	first.Unsubscribe("s1")
	second.Close()
	s.approve("s1")
	testutil.Pushed[protocol.ApprovalPush](third)
	assert.True(t, s.hub.LiveWanted(m1, "s1"))
	assert.Empty(t, s.watched())
	third.Close() // without a word
	s.waitWatched(watch{m1, "s1", false})
	assert.False(t, s.hub.LiveWanted(m1, "s1"))
}

func TestWatch_TwoPagesComeAndGo200Times_TheLastCallIsHowItIs(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	first, second := s.page(), s.page()
	for i := range 200 {
		// The one goes while the other comes, and then again.
		comes, goes := first, second
		if i%2 == 1 {
			comes, goes = second, first
		}
		comes.Subscribe("s1")
		goes.Unsubscribe("s1")
		testutil.Pushed[protocol.SubscribedPush](comes)
		if i%3 == 0 {
			comes.Unsubscribe("s1")
		}
	}
	for _, page := range []*testutil.WebClient{first, second} {
		page.Subscribe("none")
		testutil.Pushed[protocol.SessionRemovedPush](page) // has done all before
	}

	watches := s.watched()
	on := 0
	for i, w := range watches {
		if w.on {
			on++
			continue
		}
		require.True(t, i > 0 && watches[i-1].on, "off only after on")
	}
	assert.Equal(t, 200, on)
	assert.True(t, watches[len(watches)-1].on)
	assert.Equal(t, []string{"s1"}, s.hub.Watched(m1))
	second.Unsubscribe("s1")
	s.waitWatched(watch{m1, "s1", false})
}

func TestWatched_OfOneMachine(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	s.add("s2", m1)
	s.add("s3", m2)
	page := s.page()
	for _, id := range []string{"s1", "s2", "s3"} {
		page.Subscribe(id)
		testutil.Pushed[protocol.SubscribedPush](page)
	}
	s.watched()
	assert.ElementsMatch(t, []string{"s1", "s2"}, s.hub.Watched(m1))
	assert.Equal(t, []string{"s3"}, s.hub.Watched(m2))
	assert.Empty(t, s.hub.Watched("m3"))

	s.hub.Rewatch(m1)
	assert.ElementsMatch(t, []watch{{m1, "s1", true}, {m1, "s2", true}}, s.watched())
	s.hub.Rewatch("m3")
	assert.Empty(t, s.watched())

	assert.True(t, s.hub.LiveWanted(m1, "s1"))
	assert.False(t, s.hub.LiveWanted(m2, "s1"), "of another machine")
	assert.False(t, s.hub.LiveWanted(m1, "s4"))
}

func TestCloseWebSessions_EndsItsPagesOnly(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	s.add("s2", m1)
	idle, watching, waiting, other := s.pageOf("a"), s.pageOf("b"), s.pageOf("b"), s.pageOf("c")
	watching.Subscribe("s1")
	testutil.Pushed[protocol.SubscribedPush](watching)
	s.write("s2", func(*session) {
		waiting.Subscribe("s2")
		s.hub.CloseWebSessions([]string{"a", "b", "z"})
		for _, page := range []*testutil.WebClient{idle, watching, waiting} {
			assert.Equal(t, webws.StatusLoginEnded, page.ExpectClosed())
		}
	})
	s.waitWatched(watch{m1, "s1", true}, watch{m1, "s1", false})
	s.hub.Publish(push.Event{Message: machineRemoved("m3")})
	assert.Equal(t, machineRemoved("m3"), testutil.Pushed[any](other))
	s.hub.CloseWebSessions(nil)
	assert.False(t, other.Closed())
}

// A page that takes nothing can neither delay that, nor gets anything more.
func TestCloseWebSessions_ASlowPageToo(t *testing.T) {
	s := newSite(t, webws.Options{WriteTimeout: time.Hour})
	page := s.slowPage()
	s.network.Lock()
	for range 10 {
		s.hub.Publish(push.Event{Message: sessionPush("s1", 0)})
	}
	s.hub.CloseWebSessions([]string{"owner"})
	page.ExpectClosed()
	assert.Empty(t, page.Left())
	s.network.Unlock()
}

func TestDisconnectAll_EndsAllPages_AndTakesNewOnes(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	s.add("s2", m1)
	idle, watching, waiting := s.pageOf("a"), s.pageOf("b"), s.pageOf("c")
	watching.Subscribe("s1")
	testutil.Pushed[protocol.SubscribedPush](watching)
	s.write("s2", func(*session) {
		waiting.Subscribe("s2")
		s.hub.DisconnectAll()
		for _, page := range []*testutil.WebClient{idle, watching, waiting} {
			assert.Equal(t, websocket.StatusTryAgainLater, page.ExpectClosed())
		}
	})
	s.waitWatched(watch{m1, "s1", true}, watch{m1, "s1", false})
	again := s.pageOf("a")
	again.Subscribe("s1")
	testutil.Pushed[protocol.SubscribedPush](again)
}

func TestClose_EndsEverything_AndRefusesNewPages(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	idle, waiting := s.page(), s.page()
	s.write("s1", func(*session) {
		waiting.Subscribe("s1")
		require.NoError(t, s.hub.Close(t.Context()))
	})
	testutil.NothingRunning(t, "internal/webws.")
	for _, page := range []*testutil.WebClient{idle, waiting} {
		assert.Equal(t, websocket.StatusGoingAway, page.ExpectClosed())
	}
	assert.Equal(t, 503, s.refused("owner").StatusCode)

	// Whoever still has the hub does no harm.
	s.hub.Publish(approval("s1", 1), push.Event{Message: machineRemoved(m1)})
	s.hub.PublishLive(delta("s1", "text"))
	s.hub.Rewatch(m1)
	s.hub.CloseWebSessions([]string{"owner"})
	require.NoError(t, s.hub.Close(t.Context()), "for the second time")
}

func TestPublish_ViewsKeepTheirOwnTimeline(t *testing.T) {
	s := newSite(t, webws.Options{})
	s.add("s1", m1)
	old := s.page()
	current := testutil.DialWeb(t, s.url+"?view=2", http.Header{"Login": {"owner"}})
	old.Subscribe("s1")
	current.Subscribe("s1")
	assert.Equal(t, subscribed("s1", 0), testutil.Pushed[any](old))
	ack := testutil.Pushed[protocol.SubscribedPushV2](current)
	assert.Equal(t, 2, ack.View)
	assert.Equal(t, protocol.Revision("0"), ack.Revision)
	assert.NotEmpty(t, ack.Epoch)
	change := protocol.TimelineChangedPush{Type: "timeline_changed", View: 2, Epoch: ack.Epoch, Revision: "9007199254740993", SessionID: "s1"}
	row, card := record("s1", 3, "text"), approval("s1", 4)
	s.hub.Publish(row, push.Event{SessionID: "s1", Message: change}, card)
	s.hub.PublishLive(delta("s1", "new"))
	s.hub.Publish(push.Event{Message: sessionPush("s1", 1)})
	assert.Equal(t, row.Message, testutil.Pushed[any](old))
	assert.Equal(t, card.Message, testutil.Pushed[any](old))
	assert.Equal(t, change, testutil.Pushed[any](current))
	for _, page := range []*testutil.WebClient{old, current} {
		assert.Equal(t, *delta("s1", "new"), testutil.Pushed[any](page))
		assert.Equal(t, sessionPush("s1", 1), testutil.Pushed[any](page))
	}
}

func TestPublish_RejectsAmbiguousView(t *testing.T) {
	s := newSite(t, webws.Options{})
	for _, query := range []string{"view=", "view=2&view=1", "view=02", "view=other"} {
		_, res, err := testutil.TryDialWeb(t, s.url+"?"+query, http.Header{"Login": {"owner"}})
		require.Error(t, err)
		require.NotNil(t, res)
		assert.Equal(t, http.StatusBadRequest, res.StatusCode)
		require.NoError(t, res.Body.Close())
	}
}

func TestPublish_NeverBroadcastsAPrivateMessage(t *testing.T) {
	for _, event := range []push.Event{
		{Message: protocol.ToolDetailResult{}},
		{SessionID: "s1", Message: protocol.RecordPush{SessionID: "s1", Record: protocol.TimelineRecord{Kind: "tool_call"}}},
		{SessionID: "s1", Message: protocol.ToolDetailResult{}},
		{Message: protocol.TimelineChangedPush{SessionID: "s1"}},
		{SessionID: "s2", Message: protocol.TimelineChangedPush{SessionID: "s1"}},
		{Message: protocol.RecordPush{SessionID: "s1"}},
		{SessionID: "s2", Message: protocol.ApprovalPush{SessionID: "s1"}},
	} {
		for _, view := range []push.View{push.Legacy, push.Timeline} {
			assert.False(t, event.VisibleTo(view))
		}
	}
}
