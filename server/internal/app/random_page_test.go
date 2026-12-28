//go:build integration

package app

import (
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf16"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// tab is a page that shows all sessions of the project. What it knows it has from the
// interface, by the rules of the contract and by nothing else:
//
//   - It subscribes to a session, waits for the answer, and only then fetches the
//     records. What is pushed for the session before that waits until they are there.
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
	asked    map[string]*shown // the subscriptions without an answer, by the id that marks it, see open

	// Anybody may set these:
	cutAnswer atomic.Bool // the connection breaks before the answer to the next subscription has arrived
	cutHTTP   atomic.Bool // the same for the next request that changes something
}

// shown is a session that the tab shows.
type shown struct {
	id      string
	gone    bool
	settled bool  // the records are there, and everything that is pushed applies to them
	early   []any // what was pushed before that
	records []protocol.TimelineRecord
	turns   map[string]protocol.Turn                // since the subscription
	live    map[string][]protocol.MessageDeltaEvent // by message, until its record comes
}

func (r *round) newTab(name string, stream uint64) *tab {
	p := &tab{
		r: r, name: name, rnd: r.chance(stream), wire: &testutil.BreakingNetwork{},
		b:     testutil.NewBrowser(r.t, origin, func() string { return r.server.url("") }),
		shown: map[string]*shown{}, asked: map[string]*shown{},
	}
	p.b.Use(p.wire)
	p.b.SignIn(testutil.Password)
	return p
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
	ws, err := p.b.TryConnect()
	if err != nil {
		p.r.pause(p.rnd)
		return false
	}
	p.ws = ws
	p.asked = map[string]*shown{}
	// The connection counts from here on, so whatever changes now is pushed.
	var machines protocol.MachineList
	p.get("/machines", &machines)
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
		p.open(p.shown[id])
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

// open subscribes to the session.
//
// The answer is a "session" message, like those that all pages get whenever a session
// changes. If one of these arrives now, a page takes it for the answer, although it is
// not subscribed yet. That is a gap in the contract, which the test is not to hide, but
// which would hide other faults. So it asks for a session that does not exist, too: the
// server answers one after the other, so when it has said that this one is gone, the
// answer before that has come.
func (p *tab) open(s *shown) {
	if s.gone || p.ws.Closed() {
		return
	}
	s.settled, s.early = false, nil
	s.turns = map[string]protocol.Turn{}
	s.live = map[string][]protocol.MessageDeltaEvent{}
	marker := ids.New()
	p.asked[marker] = s
	if p.cutAnswer.Swap(false) {
		p.wire.Cut(1+p.rnd.IntN(300), testutil.Unbroken)
	}
	p.ws.Subscribe(s.id)
	p.ws.Subscribe(marker)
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
	case protocol.SessionRemovedPush:
		if s := p.asked[m.SessionID]; s != nil {
			delete(p.asked, m.SessionID)
			p.settle(s)
			return
		}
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

// give applies what concerns a session that the tab shows, once it can.
func (p *tab) give(s *shown, m any) {
	switch {
	case s == nil || s.gone:
	case s.settled:
		p.r.wrong(s.take(m))
	default:
		s.early = append(s.early, m)
	}
}

// settle fetches the records when the subscription is there.
func (p *tab) settle(s *shown) {
	if s.gone {
		return
	}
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
	for _, m := range s.early {
		p.r.wrong(s.take(m))
	}
	s.early = nil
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

// take returns what is wrong with a message.
func (s *shown) take(m any) (wrong string) {
	switch m := m.(type) {
	case protocol.SessionPush:
		if turn := m.Session.CurrentTurn; turn != nil {
			s.turns[turn.ID] = *turn
		}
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
	p.get("/machines", &machines)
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
