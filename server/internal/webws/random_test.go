package webws_test

import (
	"fmt"
	"math/rand/v2"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
	"github.com/open-nerve/nerveagents/server/internal/webws"
)

// Whichever comes first, no page of a login stays that has ended.
func TestConnect_WhileTheLoginEnds_NeverStays(t *testing.T) {
	s := newSite(t, webws.Options{})
	refused, closed := 0, 0
	for i := range 300 {
		login := fmt.Sprint("login ", i)
		ending := make(chan struct{})
		go func() {
			defer close(ending)
			time.Sleep(rand.N(time.Millisecond)) // about as long as it takes to connect
			s.set(func() { s.ended[login] = true })
			s.hub.CloseWebSessions([]string{login})
		}()
		page, res, err := testutil.TryDialWeb(t, s.url, http.Header{"Login": {login}})
		<-ending
		if err != nil {
			require.NotNil(t, res, "%v", err)
			require.Equal(t, http.StatusUnauthorized, res.StatusCode)
			refused++
			continue
		}
		require.Equal(t, webws.StatusLoginEnded, page.ExpectClosed())
		closed++
	}
	t.Logf("%d were refused, %d were closed", refused, closed)
}

// Pages come and go, watch and stop watching, while sessions change and disappear and
// a machine connects again. Whatever a page watches, it must get the answer first,
// then every change of it, in order; and what the machine was told last must be right.
func TestHub_EverythingAtOnce(t *testing.T) {
	seed := rand.Uint64()
	t.Logf("seed %d", seed)
	s := newSite(t, webws.Options{})
	const pages, sessions, removable, everybody = 6, 12, 4, "everybody"
	id := func(random *rand.Rand) string { return fmt.Sprint("s", random.IntN(sessions)) }
	machineOf := map[string]string{}
	for i := range sessions {
		id := fmt.Sprint("s", i)
		machineOf[id] = []string{m1, m2}[i%2]
		s.add(id, machineOf[id])
	}
	s.add(everybody, m1)
	announce := func() { // to every page, in this order
		s.write(everybody, func(found *session) {
			found.version++
			s.hub.Publish(push.Event{Message: sessionPush(everybody, found.version)})
		})
	}

	var changing, watching sync.WaitGroup
	over := make(chan struct{})
	for i := range uint64(3) {
		changing.Go(func() {
			random := rand.New(rand.NewPCG(seed, i)) //nolint:gosec // no secret
			for {
				select {
				case <-over:
					return
				default:
				}
				switch n := random.IntN(1000); {
				case n < 2:
					s.remove(fmt.Sprint("s", random.IntN(removable)))
				case n < 5:
					s.hub.CloseWebSessions([]string{fmt.Sprint(random.IntN(pages))})
				case n < 50:
					s.hub.Rewatch(m1)
				case n < 100:
					announce()
				case n < 400:
					s.hub.PublishLive(delta(id(random), "text"))
				default:
					s.approve(id(random))
				}
			}
		})
	}
	for i := range pages {
		watching.Go(func() {
			random := rand.New(rand.NewPCG(seed, uint64(100+i))) //nolint:gosec // no secret
			for range 15 {
				page, _, err := testutil.TryDialWeb(t, s.url, http.Header{"Login": {fmt.Sprint(i)}})
				if err != nil {
					continue // its login has just ended
				}
				for range random.IntN(40) {
					if page.Closed() {
						break
					}
					if random.IntN(3) == 0 {
						page.Unsubscribe(id(random))
					} else {
						page.Subscribe(id(random))
					}
				}
				finish(t, page)
				page.Close()
				page.ExpectClosed()
				s.requireInOrder(page.Left())
			}
		})
	}
	watching.Wait()
	page := s.page()
	for id := range machineOf {
		page.Subscribe(id)
	}
	close(over)
	changing.Wait()
	announce()
	finish(t, page)
	require.False(t, page.Closed(), "too slow; there is too much going on for this test")
	last := s.requireInOrder(page.Left())
	assert.Equal(t, s.sessions[everybody].version, last[everybody])

	told := map[string]bool{}
	for _, w := range s.watched() {
		assert.Equal(t, machineOf[w.session], w.machine)
		assert.True(t, w.on || told[w.session], "off only after on")
		told[w.session] = w.on
	}
	left := 0
	for id, machine := range machineOf {
		gone := s.sessions[id].gone
		if !gone {
			left++
			assert.Equal(t, s.sessions[id].version, last[id], "the latest change of %s", id)
		}
		assert.Equal(t, !gone, told[id], "what the machine was told last about %s", id)
		assert.Equal(t, !gone, s.hub.LiveWanted(machine, id))
	}
	assert.Len(t, append(s.hub.Watched(m1), s.hub.Watched(m2)...), left)
	t.Logf("%d of %d sessions are left", left, sessions)
	assert.GreaterOrEqual(t, left, sessions-removable)
}

// finish returns once the page has got everything that came of what it has asked for so
// far, or is no longer connected.
func finish(t *testing.T, page *testutil.WebClient) {
	t.Helper()
	none := ids.New()
	page.Subscribe(none) // the answer comes last
	assert.Eventually(t, func() bool {
		return page.Closed() || slices.Contains(page.Left(), any(sessionRemoved(none)))
	}, timeout, time.Millisecond)
}

// requireInOrder checks what a page has received, and returns the latest version of
// each session that it knows. It knows only what it watches, and what is for everybody.
func (s *site) requireInOrder(received []any) map[string]int {
	version := func(title *string) (n int) {
		_, err := fmt.Sscanf(*title, secret+" %d", &n)
		assert.NoError(s.t, err)
		return n
	}
	known := map[string]int{}
	for _, m := range received {
		switch m := m.(type) {
		case protocol.SubscribedPush:
			id, now := m.Session.ID, version(m.Session.Title)
			before, again := known[id]
			assert.True(s.t, !again || now >= before, "%s goes back from %d to %d", id, before, now)
			known[id] = now
		case protocol.SessionPush: // only of everybody
			id, now := m.Session.ID, version(m.Session.Title)
			before, again := known[id]
			assert.True(s.t, !again || now == before+1, "%s goes from %d to %d", id, before, now)
			known[id] = now
		case protocol.ApprovalPush:
			before, ok := known[m.SessionID]
			assert.True(s.t, ok, "%s changes before the answer, or after its end", m.SessionID)
			assert.Equal(s.t, before+1, m.RecordID, "a change of %s is missing", m.SessionID)
			known[m.SessionID] = m.RecordID
		case protocol.LivePush:
			assert.Contains(s.t, known, m.SessionID)
		case protocol.SessionRemovedPush:
			delete(known, m.SessionID)
		}
	}
	return known
}
