//go:build integration

package app

import (
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf16"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// tab is a page that shows all sessions of the project. What it knows it has from the
// interface, by the rules of the contract and by nothing else:
//
//   - The watcher instead negotiates view 2. It waits for the last published
//     revision before comparing the new history and members with the journal.
//   - Each of the two older pages subscribes to a session, and fetches the records each time it gets the answer,
//     which is "subscribed". A "session" that comes before tells nothing about that.
//   - After any end of the connection it asks who is signed in, connects again, and
//     fetches the records from the one before the oldest approval that is pending, or
//     from the last one.
//   - Everything else is what it is told.
//
// Only one goroutine at a time may use it.
type tab struct {
	r    *round
	name string
	rnd  *rand.Rand
	wire *testutil.BreakingNetwork
	b    *testutil.Browser
	ws   *testutil.WebClient

	machines map[string]protocol.Machine
	sessions map[string]protocol.Session // the list
	shown    map[string]*shown
	asked    map[string]int // how many subscriptions have no answer yet, by session

	// Anybody may set these:
	cutAnswer atomic.Bool // the connection breaks before the answer to the next subscription has arrived
	cutHTTP   atomic.Bool // the same for the next request that changes something
}

// shown is a session that the tab shows.
type shown struct {
	id       string
	gone     bool
	epoch    protocol.ToolIdentifier
	revision protocol.Revision
	answered bool // the server has answered the subscription
	settled  bool // the records are there, and everything that is pushed applies to them
	records  []protocol.TimelineRecord
	turns    map[string]protocol.Turn                // since the subscription
	live     map[string][]protocol.MessageDeltaEvent // by message, until its record comes
}

func (r *round) newTab(name string, stream uint64) *tab {
	p := &tab{
		r: r, name: name, rnd: r.chance(stream), wire: &testutil.BreakingNetwork{},
		b:     testutil.NewBrowser(r.t, origin, func() string { return r.server.url("") }),
		shown: map[string]*shown{}, asked: map[string]int{},
	}
	p.b.Use(p.wire)
	p.b.SignIn(testutil.Password)
	return p
}

func (p *tab) machinePath() string {
	if p == p.r.watcher {
		return "/machines?view=2"
	}
	return "/machines"
}

// pump applies everything that has been pushed, and connects again if the connection has
// ended. more is closed when there is something new.
func (p *tab) pump() (more <-chan struct{}) {
	for p.r.going() {
		if p.ws == nil && !p.connect() {
			continue
		}
		ended := p.ws.Closed() // before looking, as messages could come in between
		messages, changed := p.ws.TakeAll()
		for _, m := range messages {
			p.take(m)
		}
		if !ended {
			if len(messages) == 0 {
				return changed
			}
			continue
		}
		p.ws = nil
		p.r.happened(pageLost)
		if len(p.asked) > 0 {
			p.r.happened(pageLostAnswer)
		}
	}
	return p.r.ctx.Done()
}

// connect tries to connect once.
func (p *tab) connect() bool {
	if !p.get("/me", new(any)) {
		return false
	}
	connect := p.b.TryConnect
	if p == p.r.watcher {
		connect = p.b.TryConnectV2
	}
	ws, err := connect()
	if err != nil {
		p.r.pause(p.rnd)
		return false
	}
	p.ws = ws
	p.asked = map[string]int{}
	// The connection counts from here on, so whatever changes now is pushed.
	var machines protocol.MachineList
	p.get(p.machinePath(), &machines)
	p.machines = map[string]protocol.Machine{}
	for _, m := range machines.Items {
		p.machines[m.ID] = m
	}
	var sessions protocol.SessionList
	p.get("/projects/"+p.r.project+"/sessions", &sessions)
	p.sessions = map[string]protocol.Session{}
	for _, s := range sessions.Items {
		p.sessions[s.ID] = s
		p.show(s.ID)
	}
	for _, id := range slices.Sorted(maps.Keys(p.shown)) {
		s := p.shown[id]
		s.epoch, s.revision = "", ""
		p.open(s)
	}
	return true
}

// get asks until there is an answer. It returns false if what it asks for is not there.
func (p *tab) get(path string, into any) bool {
	res := p.send("GET", path, "", nil)
	switch {
	case res == nil, res.Code == http.StatusNotFound:
		return false
	case res.Code != http.StatusOK:
		p.r.t.Errorf("%s: GET %s: %d %s", p.name, path, res.Code, res.Body)
		return false
	}
	p.r.noError(json.Unmarshal(res.Body.Bytes(), into), "the answer to "+path)
	return true
}

func (p *tab) show(id string) (s *shown, isNew bool) {
	if s = p.shown[id]; s != nil {
		return s, false
	}
	s = &shown{id: id, records: []protocol.TimelineRecord{}, turns: map[string]protocol.Turn{}, live: map[string][]protocol.MessageDeltaEvent{}}
	p.shown[id] = s
	return s, true
}

// open subscribes to the session. Now and then the user leaves it at once and comes back:
// the page has left again when the first answer comes, so what it fetches then can lack
// what happens before the second one.
func (p *tab) open(s *shown) {
	if s.gone || p.ws.Closed() {
		return
	}
	s.answered, s.settled = false, false
	if p.cutAnswer.Swap(false) {
		p.wire.Cut(1+p.rnd.IntN(300), testutil.Unbroken)
	}
	if p.rnd.IntN(4) == 0 {
		p.asked[s.id]++
		p.ws.Subscribe(s.id)
		p.ws.Unsubscribe(s.id)
	}
	p.asked[s.id]++
	p.ws.Subscribe(s.id)
}

// take applies a message.
func (p *tab) take(m any) {
	switch m := m.(type) {
	case protocol.MachinePush:
		p.machines[m.Machine.ID] = m.Machine
	case protocol.MachineRemovedPush:
		delete(p.machines, m.MachineID)
	case protocol.CommandPush:
		p.r.told(p.name, m.Command)
	case protocol.SubscribedPushV2:
		s := p.subscribed(m.Session)
		s.answered, s.settled = true, true
		s.begins(m.Session)
		p.revised(s, m.Epoch, m.Revision)
	case protocol.TimelineChangedPush:
		p.revised(p.shown[m.SessionID], m.Epoch, m.Revision)
	case protocol.SubscribedPush:
		p.subscribed(m.Session)
		p.settle(p.shown[m.Session.ID], m.Session)
	case protocol.SessionRemovedPush: // which is the answer, too, if there is no such session
		delete(p.asked, m.SessionID)
		delete(p.sessions, m.SessionID)
		s, _ := p.show(m.SessionID)
		s.gone = true
	case protocol.SessionPush:
		p.sessions[m.Session.ID] = m.Session
		s, isNew := p.show(m.Session.ID)
		if isNew {
			p.open(s)
		}
		p.give(s, m)
	case protocol.RecordPush:
		p.give(p.shown[m.SessionID], m)
	case protocol.ApprovalPush:
		p.give(p.shown[m.SessionID], m)
	case protocol.TurnPush:
		p.give(p.shown[m.SessionID], m)
	case protocol.LivePush:
		p.give(p.shown[m.SessionID], m)
	}
}

func (p *tab) subscribed(session protocol.Session) *shown {
	p.sessions[session.ID] = session
	if p.asked[session.ID]--; p.asked[session.ID] == 0 {
		delete(p.asked, session.ID)
	}
	return p.shown[session.ID]
}

func (p *tab) revised(s *shown, epoch protocol.ToolIdentifier, revision protocol.Revision) {
	if s == nil || !s.answered || epoch == "" || (s.epoch != "" && s.epoch != epoch) {
		p.r.wrong("a revision arrived without a matching subscription")
		return
	}
	before, _ := strconv.ParseUint(string(s.revision), 10, 64)
	next, err := strconv.ParseUint(string(revision), 10, 64)
	if err != nil || next < before {
		p.r.wrong(fmt.Sprintf("a revision went from %d to %s", before, revision))
	}
	s.epoch, s.revision = epoch, revision
}

// give applies what concerns a session that the tab shows. The state of the session and of
// its turns goes to all pages. So it can come before the answer to the subscription, which
// will tell the same or something newer. The rest is only for those who have subscribed.
func (p *tab) give(s *shown, m any) {
	if s == nil || s.gone {
		return
	}
	switch m.(type) {
	case protocol.SessionPush, protocol.TurnPush:
	default:
		if !s.answered {
			p.r.wrong(fmt.Sprintf("%s has got a %T of %s before the answer to its subscription", p.name, m, p.r.short(s.id)))
		}
	}
	if s.settled {
		if p == p.r.watcher {
			// View 2 has no per-record pushes to pair with a text delta.
			// The legacy pages check those deltas.
			return
		}
		p.r.wrong(s.take(m))
	}
}

// settle fetches the records when the server has answered a subscription. That it has
// some already makes no difference: it may have missed others.
func (p *tab) settle(s *shown, now protocol.Session) {
	s.answered = true
	s.turns = map[string]protocol.Turn{}
	s.live = map[string][]protocol.MessageDeltaEvent{}
	s.begins(now)
	path := "/sessions/" + s.id + "/records"
	from := s.position()
	onlyNewer := from > 0
	for more := true; more; {
		query := ""
		if onlyNewer {
			query = fmt.Sprint("?after=", from)
		} else if len(s.records) > 0 {
			query = fmt.Sprint("?before=", s.records[0].ID)
		}
		var page protocol.RecordPage
		if !p.get(path+query, &page) {
			return // it has been deleted, and the page is told
		}
		for _, r := range page.Records {
			s.put(r)
			from = r.ID
		}
		more = page.HasMore
	}
	s.settled = true
}

// position is where to go on: the record before the oldest approval that is pending, or
// the last one, or 0.
func (s *shown) position() (from int64) {
	for _, r := range s.records {
		if r.Kind == "approval" && approvalOf(r).State.Status == protocol.ApprovalStateStatusPending {
			return from
		}
		from = r.ID
	}
	return from
}

// put adds a record, or replaces it.
func (s *shown) put(r protocol.TimelineRecord) {
	i, found := slices.BinarySearchFunc(s.records, r.ID, func(r protocol.TimelineRecord, id int64) int { return int(r.ID - id) })
	if found {
		s.records[i] = r
	} else {
		s.records = slices.Insert(s.records, i, r)
	}
}

// begins notes the turn that is in progress.
func (s *shown) begins(now protocol.Session) {
	if turn := now.CurrentTurn; turn != nil {
		s.turns[turn.ID] = *turn
	}
}

// take returns what is wrong with a message.
func (s *shown) take(m any) (wrong string) {
	switch m := m.(type) {
	case protocol.SessionPush:
		s.begins(m.Session)
	case protocol.TurnPush:
		s.turns[m.Turn.ID] = m.Turn
	case protocol.RecordPush:
		s.put(m.Record)
		return s.completes(m.Record)
	case protocol.ApprovalPush:
		for i, r := range s.records {
			if r.ID != int64(m.RecordID) {
				continue
			}
			body := approvalOf(r)
			body.State = m.State
			s.records[i].Body, _ = json.Marshal(body)
			return ""
		}
		return fmt.Sprintf("an approval has changed that the page does not know: record %d", m.RecordID)
	case protocol.LivePush:
		var delta protocol.MessageDeltaEvent
		if json.Unmarshal(m.Event, &delta) == nil && delta.Kind == protocol.MessageDeltaEventKindMessageDelta {
			s.live[delta.MessageID] = append(s.live[delta.MessageID], delta)
		}
	}
	return ""
}

// completes compares a message with what was shown of it while it was not complete.
func (s *shown) completes(r protocol.TimelineRecord) (wrong string) {
	if r.MessageID == nil {
		return ""
	}
	var body protocol.AgentMessageBody
	_ = json.Unmarshal(r.Body, &body)
	text := utf16.Encode([]rune(body.Text)) // offsets are counted as JavaScript does
	for _, delta := range s.live[*r.MessageID] {
		end := delta.Offset + len(utf16.Encode([]rune(delta.Text)))
		if end > len(text) || string(utf16.Decode(text[delta.Offset:end])) != delta.Text {
			wrong = fmt.Sprintf("live content does not fit the record %d", r.ID)
		}
	}
	delete(s.live, *r.MessageID)
	return wrong
}

func approvalOf(r protocol.TimelineRecord) (body protocol.ApprovalBody) {
	_ = json.Unmarshal(r.Body, &body)
	return body
}

// pending returns the approvals that the user can answer.
func (s *shown) pending() (ids []string) {
	for _, r := range s.records {
		if r.Kind != "approval" {
			continue
		}
		if body := approvalOf(r); body.State.Status == protocol.ApprovalStateStatusPending {
			ids = append(ids, body.ApprovalID)
		}
	}
	return ids
}

// differences compares everything that the tab shows with what the interface answers,
// and the turns, for which it has no path, with the database.
func (p *tab) differences(turns map[string]protocol.Turn) (list []string) {
	differs := func(what string, shown, answered any) {
		if a, b := canonical(shown), canonical(answered); a != b {
			list = append(list, fmt.Sprintf("%s shows %s as\n    %s\n  and not as\n    %s", p.name, what, cut(a), cut(b)))
		}
	}
	var machines protocol.MachineList
	p.get(p.machinePath(), &machines)
	answered := map[string]protocol.Machine{}
	for _, m := range machines.Items {
		answered[m.ID] = m
	}
	differs("the machines", p.machines, answered)

	var sessions protocol.SessionList
	p.get("/projects/"+p.r.project+"/sessions", &sessions)
	listed := map[string]protocol.Session{}
	for _, s := range sessions.Items {
		listed[s.ID] = s
	}
	differs("the sessions", p.sessions, listed)

	for _, id := range slices.Sorted(maps.Keys(p.shown)) {
		s := p.shown[id]
		if _, there := listed[id]; there == s.gone {
			list = append(list, fmt.Sprintf("%s: is %s gone? The page says %v", p.name, p.r.short(id), s.gone))
		}
		if s.gone {
			continue
		}
		if !s.settled {
			list = append(list, fmt.Sprintf("%s has no answer to its subscription to %s", p.name, p.r.short(id)))
			continue
		}
		if p == p.r.watcher {
			want := p.r.server.text("SELECT revision::text FROM session WHERE id=$1", id)
			differs("the revision of "+p.r.short(id), string(s.revision), want)
			continue
		}
		records := []protocol.TimelineRecord{}
		for more := true; more; {
			query := ""
			if len(records) > 0 {
				query = fmt.Sprint("?before=", records[0].ID)
			}
			var page protocol.RecordPage
			if !p.get("/sessions/"+id+"/records"+query, &page) {
				break
			}
			records = append(slices.Clone(page.Records), records...)
			more = page.HasMore
		}
		if a, b := outline(s.records), outline(records); a != b {
			list = append(list, fmt.Sprintf("%s shows of %s the records\n    %s\n  and not\n    %s", p.name, p.r.short(id), a, b))
		} else {
			differs("the records of "+p.r.short(id), s.records, records)
		}
		for _, turn := range slices.Sorted(maps.Keys(s.turns)) {
			differs("the turn "+p.r.short(turn), s.turns[turn], turns[turn])
		}
	}
	return list
}

func outline(records []protocol.TimelineRecord) string {
	list := []string{}
	for _, r := range records {
		entry := fmt.Sprint(r.ID, " ", r.Kind)
		if r.Kind == "approval" {
			entry += " " + string(approvalOf(r).State.Status)
		}
		list = append(list, entry)
	}
	return strings.Join(list, ", ")
}

// canonical returns the same text for values that mean the same in JSON.
func canonical(v any) string {
	data, err := json.Marshal(v)
	var plain any
	if err == nil {
		err = json.Unmarshal(data, &plain)
	}
	if err == nil {
		data, err = json.Marshal(plain)
	}
	if err != nil {
		return err.Error()
	}
	return string(data)
}

func cut(text string) string {
	if len(text) > 1500 {
		return text[:1500] + "…"
	}
	return text
}

// wait returns when there is something new, or after a moment.
func (p *tab) wait(more <-chan struct{}, limit time.Duration) {
	select {
	case <-more:
	case <-time.After(limit):
	case <-p.r.ctx.Done():
	}
}
