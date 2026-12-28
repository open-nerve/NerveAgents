//go:build integration

package app

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// operation is something that the user does, once. The browser may have to send the
// request for it several times.
type operation struct {
	number     int
	tab        string
	kind       string
	session    string
	what       string                 // the text of a prompt, the path of a project, the option and its value
	option     string                 // with which an approval is answered
	options    protocol.ChosenOptions // with which a session is created
	path, body string
	key        string
	from, to   int // when it began, and when the user had an answer, see round.moment

	unanswered int    // how often the request got no answer
	failed     int    // how often the server may have failed at it, and forgotten its key
	status     int    // of the answer, or 0
	answer     string // all of it
	code       protocol.ErrorCode
	command    string // that the server says it has created
	known      bool   // the agent already had the session when it began
	hopeless   bool   // a user had already been told then that the session is deleted
}

func (o *operation) succeeded() bool { return o.status > 0 && o.status < 400 }

// open reports whether the user cannot know what has become of it.
func (o *operation) open() bool {
	switch o.code {
	case protocol.ErrorCodeCommandResultUnknown:
		return true
	case protocol.ErrorCodeSessionNotFound:
		// Somebody has deleted the session meanwhile, and with it whatever the operation has
		// done, and what the server has remembered of an earlier attempt. If the user had been
		// told of that before the operation began, it must not have done anything.
		return !o.hopeless
	default:
		return o.status == 0
	}
}

func (o *operation) refused() bool { return !o.succeeded() && !o.open() }

// request sends the request until there is an answer, always with the same key.
func (p *tab) request(o *operation) {
	o.tab, o.key = p.name, ids.New()
	if o.session != "" {
		o.known = p.r.server.has(`SELECT native_session_id IS NOT NULL FROM session WHERE id = $1`, o.session)
	}
	p.r.begin(o)
	if p.cutHTTP.Swap(false) {
		p.breakNext(1+p.rnd.IntN(150), testutil.Unbroken)
	}
	res := p.send("POST", o.path, o.body, o, testutil.WithKey(o.key))
	if res == nil {
		return
	}
	p.r.operated(func() {
		o.status, o.answer, o.code = res.Code, res.Body.String(), codeOf(res)
		var accepted protocol.CommandAccepted // a PromptResponse has this too
		if o.succeeded() && json.Unmarshal(res.Body.Bytes(), &accepted) == nil {
			o.command = accepted.CommandID
		}
	})
	p.r.finished(o)
}

// send sends a request until there is an answer, and returns that, or nil if the round has
// taken too long. o is what the user does with it, or nil.
//
// A server that is stopping refuses new requests with 503, before it has begun with them.
// What it has begun and cuts off at the end of its grace is a 500 if the request has no
// key, or if the server has not come to look at the key. A request that needs the database
// when that has just failed is a 500 too, and its key is not kept, so that it can be
// repeated. So the page treats a 500 like no answer at all, if the test has caused it.
func (p *tab) send(method, path, body string, o *operation, options ...testutil.RequestOption) *httptest.ResponseRecorder {
	for p.r.going() {
		began := time.Now()
		res := p.b.Send(method, path, body, options...)
		failing := p.r.server.failing(began)
		failed := res.Code == http.StatusInternalServerError && failing
		if res.Code != testutil.NoAnswer && res.Code != http.StatusServiceUnavailable && !failed {
			if res.Code >= 500 && codeOf(res) == protocol.ErrorCodeInternal {
				p.r.t.Errorf("%s: %s %s: %d %s", p.name, method, path, res.Code, res.Body)
			}
			return res
		}
		if failed {
			p.r.happened(requestFailed)
		}
		if p.wire.Split() > 0 {
			p.r.reached(pageHalf)
		}
		if o != nil && res.Code != http.StatusServiceUnavailable {
			p.r.operated(func() {
				if !failed {
					o.unanswered++
				}
				if failing { // the answer that got lost can have been a 500 too
					o.failed++
				}
			})
		}
		p.r.pause(p.rnd)
	}
	return nil
}

func codeOf(res *httptest.ResponseRecorder) protocol.ErrorCode {
	if res.Code < 400 {
		return ""
	}
	var body protocol.ErrorBody
	_ = json.Unmarshal(res.Body.Bytes(), &body)
	return body.Error.Code
}

// breakNext has the next connection of the browser break after so many bytes.
func (p *tab) breakNext(in, out int) {
	first := true
	p.wire.Limit(func() (int, int) {
		if first {
			first = false
			return in, out
		}
		return testutil.Unbroken, testutil.Unbroken
	})
}

// What a user can do.
const (
	doPrompt  = "prompt"
	doAsk     = "ask" // a prompt after which the agent asks for an approval
	doCancel  = "cancel"
	doAnswer  = "answer"
	doOption  = "option"
	doRename  = "rename"
	doDelete  = "delete"
	doCreate  = "create"
	doProject = "project"
	doList    = "list"   // of the options that the agent offers
	doWait    = "wait"   // for what comes next
	doWaitFor = "waiter" // any request that waits for the machine
)

// act does one thing, which the page allows as it is just now. wanted is what the round
// needs most, or nothing.
func (p *tab) act(wanted string) {
	more := p.pump()
	if len(p.asked) > 0 { // the page is still loading
		p.wait(more, 2*time.Millisecond)
		return
	}
	s := p.choose(wanted)
	if s == nil {
		p.do(doCreate, nil)
		return
	}
	pending := s.pending()
	busy := p.sessions[s.id].CurrentTurn != nil
	chance := p.rnd.IntN(100)
	kind := doWait
	switch {
	case wanted == doDelete, wanted == doProject, wanted == doOption:
		kind = wanted
	case wanted == doWaitFor:
		kind = []string{doOption, doProject, doList}[chance%3]
	case wanted == doAsk && !busy:
		kind = doAsk
	case chance < 4:
		kind = doDelete
	case chance < 7:
		kind = doCreate
	case chance < 11:
		kind = doRename
	case chance < 15:
		kind = doProject
	case chance < 18:
		kind = doList
	case chance < 26:
		kind = doOption
	case chance < 30:
		kind = doPrompt // whatever is going on: the other tab may have been faster
	case len(pending) > 0 && chance < 80:
		kind = doAnswer
	case busy && chance < 60:
		kind = doCancel
	case !busy && chance < 60:
		kind = doPrompt
	case !busy:
		kind = doAsk
	}
	switch kind {
	case doWait:
		p.wait(more, 2*time.Millisecond)
	case doDelete:
		p.delete(s, wanted == doDelete, busy)
	default:
		p.do(kind, s)
	}
}

func (p *tab) delete(s *shown, whileAway, busy bool) {
	if whileAway {
		p.r.away.Store(true)
		p.r.wire.Cut(0, 0)
		defer p.r.away.Store(false)
		p.r.waitFor(func() string { return missing(!p.r.edge.State().Connected, "the end of its connection") })
	}
	if o := p.do(doDelete, s); !o.succeeded() {
		return
	}
	if busy {
		p.r.happened(deletedDuringTurn)
	}
	if whileAway && !p.r.edge.State().Connected { // the other tab may have ended that
		p.r.happened(deletedWhileAway)
	}
}

// choose returns one of the sessions that are there, or nil if there should be another.
func (p *tab) choose(wanted string) *shown {
	var found, idle, begun []*shown
	for _, id := range slices.Sorted(maps.Keys(p.sessions)) {
		s := p.shown[id]
		if s == nil || s.gone || !s.settled {
			continue
		}
		found = append(found, s)
		if p.sessions[id].CurrentTurn == nil {
			idle = append(idle, s)
		}
		if len(s.records) > 0 {
			begun = append(begun, s)
		}
	}
	if len(found) < 2 {
		return nil
	}
	switch {
	case wanted == doAsk && len(idle) > 0:
		found = idle
	case wanted == doOption && len(begun) > 0: // otherwise the machine has nothing to do with it
		found = begun
	}
	return found[p.rnd.IntN(len(found))]
}

// do carries out one operation in the session, if it needs one.
func (p *tab) do(kind string, s *shown) *operation {
	n := p.r.number()
	o := &operation{number: n, kind: kind}
	if s != nil && kind != doCreate && kind != doProject && kind != doList {
		o.session = s.id
		o.path = "/sessions/" + s.id
	}
	switch kind {
	case doPrompt, doAsk:
		o.what = textOf(n, kind == doAsk)
		o.path += "/prompt"
		o.body = canonical(protocol.PromptRequest{Text: o.what})
	case doCancel:
		o.path += "/cancel"
	case doAnswer:
		pending := s.pending()
		if len(pending) == 0 {
			return o
		}
		o.what = pending[0]
		o.path += "/approvals/" + o.what + "/answer"
		o.option = []string{"yes", "no"}[p.rnd.IntN(2)]
		o.body = canonical(protocol.AnswerApprovalRequest{OptionID: o.option})
	case doOption:
		choice := []protocol.SetOptionRequest{
			{Option: "model", Value: "fast"}, {Option: "model", Value: "deep"}, {Option: "model", Value: "plain"},
			{Option: "effort", Value: "low"}, {Option: "effort", Value: "high"},
			{Option: "mode", Value: "ask"}, {Option: "mode", Value: "auto"}, {Option: "mode", Value: "secret"},
		}[p.rnd.IntN(8)]
		o.what = fmt.Sprint(choice.Option, "=", choice.Value)
		o.path += "/options"
		o.body = canonical(choice)
	case doCreate:
		o.path = "/projects/" + p.r.project + "/sessions"
		deep, high, auto := "deep", "high", "auto"
		o.options = []protocol.ChosenOptions{{}, {Model: &deep}, {Effort: &high, Mode: &auto}}[p.rnd.IntN(3)]
		o.body = canonical(protocol.CreateSessionRequest{Agent: protocol.AgentKindCodex, Options: o.options})
	case doProject:
		o.what = fmt.Sprintf("/secret/place/%d", n)
		if p.rnd.IntN(3) == 0 {
			o.what += "/missing"
		}
		o.path = "/machines/" + p.r.machine + "/projects"
		o.body = canonical(protocol.CreateProjectRequest{Path: o.what})
	default:
		p.simple(o)
		return o
	}
	p.request(o)
	return o
}

func textOf(n int, ask bool) string {
	if ask {
		return fmt.Sprintf("p%d: ask me a secret question", n)
	}
	return fmt.Sprintf("p%d: a secret question", n)
}

// simple does what needs no key, as doing it twice changes nothing.
func (p *tab) simple(o *operation) {
	method, body := "", ""
	switch o.kind {
	case doRename:
		method = "PATCH"
		o.what = fmt.Sprintf("title %d of a secret", o.number) // no title begins like another one
		body = canonical(protocol.UpdateSessionRequest{Title: o.what})
	case doDelete:
		method = "DELETE"
	case doList:
		method, o.path = "GET", "/projects/"+p.r.project+"/options?agent=codex"
	}
	o.tab = p.name
	p.r.begin(o)
	res := p.send(method, o.path, body, o)
	if res == nil {
		return
	}
	p.r.operated(func() { o.status, o.answer, o.code = res.Code, res.Body.String(), codeOf(res) })
	p.r.finished(o)
}

func (o *operation) String() string {
	parts := []string{fmt.Sprintf("#%d", o.number), o.tab, o.kind}
	if o.what != "" && o.kind != doPrompt && o.kind != doAsk {
		parts = append(parts, o.what)
	}
	return strings.Join(parts, " ")
}
