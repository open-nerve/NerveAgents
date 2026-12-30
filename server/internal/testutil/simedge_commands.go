package testutil

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// simSession is what the program remembers of a session while its agent is open.
type simSession struct {
	id      string
	gone    bool          // deleted
	last    chan struct{} // closed when the latest operation has ended; they come one after the other
	waiting map[string]*simPrompt
	turn    *simTurn // that is running
	title   string
	options *protocol.SessionOptions // or nil, before the agent has said them
	open    bool                     // the agent has it, so that its options are reported after every reconnect
	unsent  bool                     // they have changed while there was no connection
}

// simPrompt is a prompt that the agent does not have yet.
type simPrompt struct{ cancelled bool }

func (p *simProgram) session(id string) *simSession {
	if p.sessions[id] == nil {
		p.sessions[id] = &simSession{id: id, waiting: map[string]*simPrompt{}}
	}
	return p.sessions[id]
}

// command begins to carry out a command. What takes time is done elsewhere, so that a
// cancel is not held up by the prompt that it is for.
func (p *simProgram) command(c *protocol.Command) {
	switch c.Kind {
	case protocol.CommandKindPrompt:
		params := paramsOf[protocol.PromptParams](p, c)
		p.begun(c, params.TurnID, func() {
			s := p.session(params.SessionID)
			waiting := &simPrompt{}
			s.waiting[params.TurnID] = waiting
			p.after(s, c, func() { p.prompt(s, waiting, c, params) })
		})
	case protocol.CommandKindCancel:
		params := paramsOf[protocol.CancelParams](p, c)
		p.begun(c, "", func() { p.cancelTurn(c, params) })
	case protocol.CommandKindAnswerApproval:
		params := paramsOf[protocol.AnswerApprovalParams](p, c)
		p.begun(c, "", func() { p.answer(c, params) })
	case protocol.CommandKindSetOption:
		params := paramsOf[protocol.SetOptionParams](p, c)
		p.begun(c, "", func() {
			s := p.session(params.SessionID)
			p.after(s, c, func() { p.setOption(s, c, params) })
		})
	case protocol.CommandKindCloseSession:
		params := paramsOf[protocol.CloseSessionParams](p, c)
		p.begun(c, "", func() {
			p.forget(params.SessionID)
			p.done(c)
			p.finish(c.CommandID, struct{}{})
		})
	case protocol.CommandKindCheckDir:
		params := paramsOf[protocol.CheckDirParams](p, c)
		p.begun(c, "", func() {
			p.later(c, func() {
				if strings.Contains(params.Path, "missing") {
					p.refuse(c.CommandID, protocol.ErrorCodeDirNotFound)
					return
				}
				p.done(c)
				p.finish(c.CommandID, protocol.CheckDirResult{ResolvedPath: params.Path})
			})
		})
	case protocol.CommandKindListOptions:
		p.begun(c, "", func() {
			p.later(c, func() {
				options, _ := offered(protocol.ChosenOptions{})
				p.done(c)
				p.finish(c.CommandID, protocol.ListOptionsResult{Options: options})
			})
		})
	}
}

func paramsOf[T any](p *simProgram, c *protocol.Command) (params T) {
	if err := json.Unmarshal(c.Params, &params); err != nil {
		p.e.t.Errorf("the parameters of a command: %s: %v", c.Kind, err)
	}
	return params
}

// begun does the work of a command that the program has not seen before.
func (p *simProgram) begun(c *protocol.Command, turnID string, work func()) {
	p.do(func() {
		if p.begin(c.CommandID, turnID) {
			work()
		}
	})
}

// done notes that a command has taken effect. The program can be killed before it stores
// the result.
func (p *simProgram) done(c *protocol.Command) {
	p.e.journal.add(c)
	p.written()
}

// pause is how long everything takes that is not immediate.
const pause = time.Millisecond

func (p *simProgram) later(c *protocol.Command, work func()) {
	p.goroutines.Go(func() {
		p.takeTime(c)
		p.do(work)
	})
}

func (p *simProgram) takeTime(c *protocol.Command) {
	p.sleep(pause)
	if p.e.o.Work != nil {
		p.e.o.Work(p.ctx, c)
	}
}

// after does the work of an operation when all earlier ones of the session have ended.
func (p *simProgram) after(s *simSession, c *protocol.Command, work func()) {
	before, ended := s.last, make(chan struct{})
	s.last = ended
	p.goroutines.Go(func() {
		defer close(ended)
		if before != nil {
			<-before // which also ends when the program does
		}
		p.takeTime(c)
		work()
	})
}

func (p *simProgram) prompt(s *simSession, waiting *simPrompt, c *protocol.Command, params protocol.PromptParams) {
	plan := p.e.o.Plan(params.Text)
	native := ""
	p.do(func() {
		delete(s.waiting, params.TurnID)
		options, refused := offered(params.Options)
		switch {
		case s.gone:
			p.refuse(c.CommandID, protocol.ErrorCodeNoTurnInProgress)
		case waiting.cancelled:
			if !s.open && refused == "" { // the agent was being started for it, and stays
				s.open = true
				p.inform(s, options)
			}
			p.refuse(c.CommandID, protocol.ErrorCodeNoTurnInProgress)
		case s.turn != nil:
			p.refuse(c.CommandID, protocol.ErrorCodeTurnInProgress)
		case plan.Refuse != "":
			p.refuse(c.CommandID, plan.Refuse)
		case refused != "":
			p.inform(s, options)
			p.refuse(c.CommandID, protocol.ErrorCodeOptionInvalid, refused)
		default:
			native = "native-" + ids.New()
			if params.NativeSessionID != nil {
				native = *params.NativeSessionID
			}
			p.handOver(s, c, params, native, plan)
			p.inform(s, options)
		}
	})
	if native == "" {
		return
	}
	p.sleep(pause) // the agent is faster now and then
	p.do(func() { p.finish(c.CommandID, protocol.PromptResult{NativeSessionID: native}) })
}

func (p *simProgram) handOver(s *simSession, c *protocol.Command, params protocol.PromptParams, native string, plan SimPlan) {
	spool := p.e.disk.spool(s.id)
	spool.next = max(spool.next, params.LastSeq+1)
	mark := &simMark{turnID: params.TurnID, nativeSessionID: native, tracked: params.TrackTools != nil && *params.TrackTools}
	p.e.disk.marks[s.id] = mark
	p.e.journal.add(c) // at once: if there is a mark, the turn has begun
	if mark.tracked {
		p.record(s.id, mark.turnID, "tool_tracking", "", protocol.ToolTrackingBody{Mode: "enabled"})
	} else {
		p.written()
	}
	s.title, s.open = "a secret title", true
	s.turn = newSimTurn(p, s, mark, plan)
	p.goroutines.Go(s.turn.run)
}

func (p *simProgram) cancelTurn(c *protocol.Command, params protocol.CancelParams) {
	s := p.sessions[params.SessionID]
	switch {
	case s != nil && s.waiting[params.TurnID] != nil:
		s.waiting[params.TurnID].cancelled = true
	case s != nil && s.turn != nil && s.turn.mark.turnID == params.TurnID:
		s.turn.cancel()
	default:
		p.refuse(c.CommandID, protocol.ErrorCodeNoTurnInProgress)
		return
	}
	p.done(c)
	p.finish(c.CommandID, struct{}{})
}

func (p *simProgram) answer(c *protocol.Command, params protocol.AnswerApprovalParams) {
	s := p.sessions[params.SessionID]
	if s == nil || s.turn == nil || s.turn.asked[params.ApprovalID] == nil {
		p.refuse(c.CommandID, protocol.ErrorCodeApprovalNotPending)
		return
	}
	p.done(c)
	p.resolve(s.id, s.turn.mark, params.ApprovalID, c.CommandID, protocol.ApprovalResolvedBody{
		Outcome: protocol.ApprovalResolvedBodyOutcomeAnswered, OptionID: &params.OptionID,
	})
	close(s.turn.asked[params.ApprovalID])
	delete(s.turn.asked, params.ApprovalID)
	p.finish(c.CommandID, struct{}{})
}

func (p *simProgram) setOption(s *simSession, c *protocol.Command, params protocol.SetOptionParams) {
	var late func() // what the agent does after all
	p.do(func() {
		if s.gone {
			p.refuse(c.CommandID, protocol.ErrorCodeCommandUndelivered)
			return
		}
		s.open = true
		chosen := params.Options
		if s.options != nil {
			chosen = chosenOf(*s.options)
		}
		before, _ := offered(chosen)
		switch params.Option {
		case protocol.OptionIDModel:
			chosen.Model = &params.Value
		case protocol.OptionIDEffort:
			chosen.Effort = &params.Value
		case protocol.OptionIDMode:
			chosen.Mode = &params.Value
		}
		options, refused := offered(chosen)
		if refused == params.Option {
			p.inform(s, before)
			p.refuse(c.CommandID, protocol.ErrorCodeOptionInvalid, refused)
			return
		}
		if answer := p.e.o.Answers(c); answer != InTime {
			late = func() {
				p.late--
				if answer == LateAndChanged && !s.gone {
					p.e.journal.add(c)
					p.inform(s, options)
				}
			}
			p.late++
			p.refuse(c.CommandID, protocol.ErrorCodeInternal)
			return
		}
		s.options = &options
		p.done(c)
		p.e.journal.Options[s.id] = SimOptions{SessionOptions: options, stored: true}
		p.finish(c.CommandID, protocol.SetOptionResult{Options: options})
	})
	if late != nil { // the next operation of the session has to wait for the agent too
		p.sleep(pause)
		p.do(late)
	}
}

// The options that every agent offers. The model "plain" has no effort.
var (
	models  = []string{"fast", "deep", "plain"}
	efforts = []string{"low", "high"}
	modes   = []string{"ask", "auto"}
)

// Offered returns the options of a session for which these are chosen, as a SimEdge
// reports them.
func Offered(chosen protocol.ChosenOptions) protocol.SessionOptions {
	options, _ := offered(chosen)
	return options
}

// offered returns the options of a session for which these are chosen, and one that the
// agent does not accept, if there is one. In its place the first choice is current.
func offered(chosen protocol.ChosenOptions) (options protocol.SessionOptions, refused protocol.OptionID) {
	choice := func(id protocol.OptionID, values []string, chosen *string) *protocol.OptionChoice {
		o := &protocol.OptionChoice{Current: values[0]}
		found := chosen == nil
		for _, v := range values {
			o.Choices = append(o.Choices, protocol.Choice{Value: v, Label: v})
			if chosen != nil && *chosen == v {
				o.Current, found = v, true
			}
		}
		if !found {
			refused = id
		}
		return o
	}
	options.Mode = choice(protocol.OptionIDMode, modes, chosen.Mode)
	if chosen.Model != nil && *chosen.Model == "plain" {
		if chosen.Effort != nil {
			refused = protocol.OptionIDEffort
		}
	} else {
		options.Effort = choice(protocol.OptionIDEffort, efforts, chosen.Effort)
	}
	options.Model = choice(protocol.OptionIDModel, models, chosen.Model)
	return options, refused
}

func chosenOf(o protocol.SessionOptions) (chosen protocol.ChosenOptions) {
	current := func(o *protocol.OptionChoice) *string {
		if o == nil {
			return nil
		}
		return &o.Current
	}
	return protocol.ChosenOptions{Model: current(o.Model), Effort: current(o.Effort), Mode: current(o.Mode)}
}

// inform reports the options and the title of a session.
func (p *simProgram) inform(s *simSession, options protocol.SessionOptions) {
	s.options = &options
	p.e.journal.Options[s.id] = SimOptions{SessionOptions: options, Uncertain: !s.open}
	p.sendInfo(s)
}

func (p *simProgram) sendInfo(s *simSession) {
	if s.unsent = p.line == nil; s.unsent {
		return
	}
	info := &protocol.SessionInfo{Type: protocol.SessionInfoTypeSessionInfo, SessionID: s.id, Options: s.options}
	if title := s.title; title != "" { // a copy, as the message is encoded later
		info.Title = &title
	}
	p.send(info)
}

func (p *simProgram) watch(l *simLine, m *protocol.Watch) {
	l.watched[m.SessionID] = m.On
	if s := p.sessions[m.SessionID]; m.On && s != nil && s.turn != nil {
		s.turn.showAll()
	}
}
