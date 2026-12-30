package testutil

import (
	"encoding/json"
	"hash/fnv"
	"math/rand/v2"
	"runtime"
	"strings"
	"unicode/utf16"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// SimPlan is how an agent behaves in a turn.
type SimPlan struct {
	Refuse   protocol.ErrorCode // of the prompt: there is no turn then
	Steps    []SimStep
	Size     int                    // of each message, about so many bytes
	End      protocol.TurnEndReason // or completed, if there is none
	Stubborn bool                   // a cancel does not stop it, only its approvals
}

// SimStep is one thing that an agent does.
type SimStep string

// What an agent can do.
const (
	SimSays        SimStep = "says"      // a message
	SimWorks       SimStep = "works"     // with a tool, recorded only for tracked prompts
	SimLinkedTools SimStep = "linked"    // two calls, a message, then approvals for the second
	SimCounts      SimStep = "counts"    // its tokens, only seen live
	SimNotices     SimStep = "notices"   // a notice
	SimAsks        SimStep = "asks"      // for an approval, and waits for the answer
	SimAsksBoth    SimStep = "asks both" // for two at the same time
)

// PlanTurn returns the behaviour of an agent for this text, which depends on nothing
// but the seed and the text.
func PlanTurn(seed uint64, text string) SimPlan {
	h := fnv.New64a()
	_, _ = h.Write([]byte(text))
	r := rand.New(rand.NewPCG(seed, h.Sum64())) //nolint:gosec // chance in a test
	if r.IntN(15) == 0 {
		return SimPlan{Refuse: protocol.ErrorCodeAgentNotSignedIn}
	}
	steps := []SimStep{SimSays, SimSays, SimSays, SimWorks, SimCounts, SimNotices, SimAsks, SimAsksBoth}
	plan := SimPlan{Size: 10 << r.IntN(10), Stubborn: r.IntN(5) == 0}
	for range r.IntN(7) {
		plan.Steps = append(plan.Steps, steps[r.IntN(len(steps))])
	}
	switch r.IntN(8) {
	case 0:
		plan.End = protocol.TurnEndReasonFailed
	case 1:
		plan.End = protocol.TurnEndReasonInterrupted // the agent has crashed
	}
	return plan
}

// simTurn is a turn that is running.
type simTurn struct {
	p       *simProgram
	session *simSession
	mark    *simMark
	plan    SimPlan

	cancelled chan struct{}
	asked     map[string]chan struct{} // the approvals that wait; closed with the answer

	// What a page that begins to watch has to see:
	messageID, text string // unfinished
	usage           *protocol.UsageEvent
}

func newSimTurn(p *simProgram, s *simSession, mark *simMark, plan SimPlan) *simTurn {
	return &simTurn{p: p, session: s, mark: mark, plan: plan, cancelled: make(chan struct{}), asked: map[string]chan struct{}{}}
}

// cancel can be called more than once.
func (t *simTurn) cancel() {
	select {
	case <-t.cancelled:
	default:
		close(t.cancelled)
	}
}

func (t *simTurn) isCancelled() bool {
	select {
	case <-t.cancelled:
		return true
	default:
		return false
	}
}

// do is simProgram.do, and also ends with the session.
func (t *simTurn) do(fn func()) {
	t.p.do(func() {
		if t.session.gone {
			runtime.Goexit()
		}
		fn()
	})
}

func (t *simTurn) run() {
	for _, step := range t.plan.Steps {
		if t.isCancelled() && !t.plan.Stubborn {
			break
		}
		t.p.sleep(pause)
		switch step {
		case SimSays:
			t.say()
		case SimWorks:
			t.work()
		case SimLinkedTools:
			t.linkedTools()
		case SimCounts:
			t.do(func() {
				t.usage = &protocol.UsageEvent{Kind: protocol.UsageEventKindUsage, Used: 10, Size: 100}
				t.show(t.usage)
			})
		case SimNotices:
			t.do(func() { t.notice(protocol.ErrorCodeSpoolFull) })
		case SimAsks:
			t.ask(1, "")
		case SimAsksBoth:
			t.ask(2, "")
		}
	}
	t.p.sleep(pause)
	t.do(t.end)
}

// say says a message piece by piece, and stores it when it is complete.
func (t *simTurn) say() {
	id := "message-" + ids.New()
	t.do(func() { t.messageID, t.text = id, "" })
	for _, piece := range []string{"a secret answer 🙂 ", strings.Repeat("and so on ", t.plan.Size/10), "."} {
		t.do(func() {
			t.show(t.delta(len(utf16.Encode([]rune(t.text))), piece))
			t.text += piece
		})
		t.p.sleep(pause)
	}
	t.do(func() {
		m := &simMessage{nativeID: id, text: t.text, noted: t.mark.tracked}
		t.mark.said = append(t.mark.said, m)
		t.messageID = ""
		t.p.record(t.session.id, t.mark.turnID, "agent_message", id, protocol.AgentMessageBody{Text: m.text})
		m.noted = true
		t.p.written()
	})
}

func (t *simTurn) delta(offset int, text string) *protocol.MessageDeltaEvent {
	return &protocol.MessageDeltaEvent{Kind: protocol.MessageDeltaEventKindMessageDelta, MessageID: t.messageID, Offset: offset, Text: text}
}

func (t *simTurn) work() {
	if !t.mark.tracked {
		return // A recovered v1 prompt does not start recording tools midway.
	}
	call := protocol.ToolCallBody{
		CallKey: protocol.ToolIdentifier(ids.New()),
		Summary: protocol.ToolSummary{Action: "run_command", Status: "running", Runtime: "unsupported", History: "unsupported"},
	}
	t.do(func() { t.p.record(t.session.id, t.mark.turnID, "tool_call", "", call) })
	t.p.sleep(pause)
	t.do(func() {
		call.Summary.Status = "succeeded"
		t.p.record(t.session.id, t.mark.turnID, "tool_update", "", call)
	})
}

// Two simultaneous identical commands have separate outcomes. Their updates
// and the two cards belong to different segments. A crash can split any pair.
func (t *simTurn) linkedTools() {
	first, second := protocol.ToolIdentifier(ids.New()), protocol.ToolIdentifier(ids.New())
	report := func(kind string, key protocol.ToolIdentifier, status protocol.ToolStatus) {
		t.do(func() {
			t.p.record(t.session.id, t.mark.turnID, kind, "", protocol.ToolCallBody{
				CallKey: key, Summary: protocol.ToolSummary{Action: "run_command", Status: status, Runtime: "unsupported", History: "unsupported"},
			})
		})
	}
	report("tool_call", first, "running")
	report("tool_call", second, "pending")
	t.say()
	report("tool_update", first, "failed")
	t.ask(2, second)
	if t.isCancelled() {
		report("tool_update", second, "cancelled")
		return
	}
	report("tool_update", second, "running")
	t.p.sleep(pause)
	report("tool_update", second, "succeeded")
}

func (t *simTurn) notice(code protocol.ErrorCode) {
	t.p.record(t.session.id, t.mark.turnID, "notice", "", protocol.NoticeBody{Code: code, Message: "a secret notice"})
}

// ask asks for approvals and waits until each is answered, or the turn is cancelled.
func (t *simTurn) ask(n int, key protocol.ToolIdentifier) {
	var answers []chan struct{}
	t.do(func() {
		for range n {
			id, answered := "approval-"+ids.New(), make(chan struct{})
			t.mark.approvals = append(t.mark.approvals, id) // first, or nobody would know after a crash that it is open
			t.p.written()
			command := "a secret command"
			t.p.record(t.session.id, t.mark.turnID, "approval_requested", "", protocol.ApprovalRequestedBody{
				ApprovalID: id, ToolKind: "execute", Title: "a secret title", Detail: protocol.ApprovalDetail{Command: &command},
				Options: []protocol.ApprovalOption{
					{OptionID: "yes", Kind: protocol.ApprovalOptionKindAllowOnce, Label: "Yes"},
					{OptionID: "no", Kind: protocol.ApprovalOptionKindRejectOnce, Label: "No"},
				},
			})
			if key != "" {
				t.p.record(t.session.id, t.mark.turnID, "approval_link", "", protocol.ApprovalLinkBody{CallKey: key, ApprovalID: id})
			}
			t.asked[id] = answered
			answers = append(answers, answered)
		}
	})
	for _, answered := range answers {
		select {
		case <-answered:
		case <-t.cancelled:
		case <-t.p.ctx.Done():
			return
		}
	}
	t.do(t.withdraw) // what is left after a cancel
}

func (t *simTurn) withdraw() {
	for _, id := range sortedKeys(t.asked) {
		delete(t.asked, id)
		t.p.resolve(t.session.id, t.mark, id, "", protocol.ApprovalResolvedBody{Outcome: protocol.ApprovalResolvedBodyOutcomeExpired})
	}
}

func (t *simTurn) end() {
	body := protocol.TurnEndBody{Reason: t.plan.End, Usage: &protocol.Usage{InputTokens: 1, OutputTokens: 2, TotalTokens: 3}}
	took := 5
	body.DurationMs = &took
	switch {
	case t.isCancelled() && !t.plan.Stubborn:
		body.Reason = protocol.TurnEndReasonCancelled
	case body.Reason == "":
		body.Reason = protocol.TurnEndReasonCompleted
	case body.Reason == protocol.TurnEndReasonFailed:
		message := "a secret reason"
		body.Message = &message
	case body.Reason == protocol.TurnEndReasonInterrupted:
		t.notice(protocol.ErrorCodeAdapterExited)
	}
	t.p.endTurn(t.session.id, t.mark, body)
	t.session.turn = nil
}

// show sends live content, if anybody watches.
func (t *simTurn) show(event any) {
	if l := t.p.line; l != nil && l.watched[t.session.id] {
		data := json.RawMessage(t.p.encode(event))
		t.p.send(&protocol.Live{Type: protocol.LiveTypeLive, SessionID: t.session.id, TurnID: t.mark.turnID, Event: data})
	}
}

// showAll is for a page that has just begun to watch.
func (t *simTurn) showAll() {
	if t.messageID != "" && t.text != "" {
		t.show(t.delta(0, t.text))
	}
	if t.usage != nil {
		t.show(t.usage)
	}
}
