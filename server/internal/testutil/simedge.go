package testutil

import (
	"context"
	"net/http"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// SimEdge is an edge program that obeys the contract, with simulated agents. It connects
// by itself, and again whenever the connection ends; it carries out each command once;
// it keeps its records and the results of commands until the server has confirmed them.
//
// It can be killed at any moment, and starts again at once. What is on its "disk"
// survives that (see simDisk), everything else is gone: as the contract has it, a turn
// that was running ends as interrupted, and its open approvals as expired, before there
// are new commands.
//
// It decides by chance how an agent behaves, but always the same way for the same seed
// and the same text of the user, see PlanTurn. It does not notice a server that is
// silent; the real program does.
type SimEdge struct {
	t testing.TB
	o SimEdgeOptions

	stop    context.CancelFunc
	stopped chan struct{}

	mu         sync.Mutex // of everything below, and of all that belongs to the program
	disk       *simDisk
	journal    SimJournal
	program    *simProgram // that is running
	crashAfter int         // so many writes to the disk; 0 is never
}

// SimEdgeOptions are what a SimEdge needs to know. All but the first three can be left
// out.
type SimEdgeOptions struct {
	MachineID, Credential string
	URL                   func() string // of the edge gateway just then, or nothing while there is no server

	HTTP *http.Client // to connect with, such as that of a BreakingNetwork
	Seed uint64

	// Plan says how the agent behaves in the turn of a prompt, in place of PlanTurn.
	Plan func(text string) SimPlan

	// ObserveAck pairs an acknowledgement with the next batch for that
	// session on this connection, before Receive can lose the answer.
	ObserveAck func(*protocol.Records, *protocol.RecordsAck)

	// Receive is asked about every message of the server before it is handled. It can wait.
	Receive func(protocol.CenterToEdge) SimDelivery

	// Work is called when the program has begun with a command that takes time, which are
	// all but cancel, answer_approval and close_session. It can wait until ctx ends, which it
	// does when the program is killed.
	Work func(ctx context.Context, c *protocol.Command)

	// Answers says for each option that is to be changed when the agent answers. It must not
	// use the SimEdge.
	Answers func(setOption *protocol.Command) SimAnswer

	// Interrupted is told what the end of a connection, or of the program, has interrupted.
	// It must not use the SimEdge.
	Interrupted func(SimInterrupted)
}

// SimDelivery is what becomes of a message on its way to a SimEdge.
type SimDelivery int

// A message arrives. Or the connection ends just before it does. Or it arrives twice.
const (
	Delivered SimDelivery = iota
	Lost
	Repeated
)

// SimAnswer is what an agent does that is to change an option.
type SimAnswer int

// The agent changes it at once. Or the program has given up by the time that the agent
// answers, and has reported internal; the option can have changed all the same.
const (
	InTime SimAnswer = iota
	LateAndChanged
	LateAndRefused
)

// SimInterrupted counts what was going on when a connection has ended.
type SimInterrupted struct {
	Killed    bool // the program has ended too
	Half      bool // a message of the server has arrived only in part
	Records   int  // sent and not confirmed
	Results   int  // of commands, the same
	Commands  int  // received and still without a result
	Turns     int
	Approvals int // that wait for the user
}

// NewSimEdge starts an edge program, which ends with the test.
func NewSimEdge(t testing.TB, o SimEdgeOptions) *SimEdge {
	if o.HTTP == nil {
		o.HTTP = (&BreakingNetwork{}).Client()
	}
	if o.Plan == nil {
		o.Plan = func(text string) SimPlan { return PlanTurn(o.Seed, text) }
	}
	if o.Receive == nil {
		o.Receive = func(protocol.CenterToEdge) SimDelivery { return Delivered }
	}
	if o.Answers == nil {
		o.Answers = func(*protocol.Command) SimAnswer { return InTime }
	}
	if o.Interrupted == nil {
		o.Interrupted = func(SimInterrupted) {}
	}
	e := &SimEdge{t: t, o: o, stopped: make(chan struct{}), disk: newSimDisk(), journal: newSimJournal()}
	var ctx context.Context
	ctx, e.stop = context.WithCancel(context.Background())
	e.program = e.newProgram(ctx)
	go e.run(ctx)
	t.Cleanup(e.Stop)
	return e
}

// Stop ends the program for good, and returns when nothing of it is running any more.
func (e *SimEdge) Stop() {
	e.stop()
	<-e.stopped
}

// Kill ends the program without any warning. It starts again at once.
func (e *SimEdge) Kill() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.program.kill()
}

// KillAfter is Kill right after so many more writes to the disk: between two steps that
// belong together, before the server is told what was written.
func (e *SimEdge) KillAfter(writes int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.crashAfter = writes
}

func (e *SimEdge) run(ctx context.Context) {
	defer close(e.stopped)
	for ctx.Err() == nil {
		e.mu.Lock()
		p := e.program
		e.mu.Unlock()
		p.goroutines.Go(p.main)
		p.goroutines.Wait() // the next one finds nobody else at its disk
		p.cancel()
		e.mu.Lock()
		p.tell(nil, false) // if it was killed without a connection
		e.program = e.newProgram(ctx)
		e.mu.Unlock()
	}
}

// simProgram is what ends when the program does: the memory of a SimEdge.
type simProgram struct {
	e          *SimEdge
	ctx        context.Context
	cancel     context.CancelFunc
	goroutines sync.WaitGroup

	// Under e.mu:
	killed   bool
	told     bool     // of its end
	line     *simLine // while the server has accepted the connection
	sessions map[string]*simSession
	late     int // answers of agents for which it does not wait any more
}

func (e *SimEdge) newProgram(ctx context.Context) *simProgram {
	p := &simProgram{e: e, sessions: map[string]*simSession{}}
	p.ctx, p.cancel = context.WithCancel(ctx)
	return p
}

func (p *simProgram) main() {
	p.do(p.recover)
	const shortest, longest = time.Millisecond, 50 * time.Millisecond
	for wait := shortest; ; wait = min(2*wait, longest) {
		if p.connect() {
			wait = shortest
		}
		p.sleep(wait)
	}
}

// do has nothing else happen during fn. If the program is killed, before fn or in it,
// the goroutine ends here.
func (p *simProgram) do(fn func()) {
	p.e.mu.Lock()
	defer p.e.mu.Unlock()
	if p.killed || p.ctx.Err() != nil {
		runtime.Goexit()
	}
	fn()
}

// kill needs the lock.
func (p *simProgram) kill() {
	if !p.killed {
		p.killed = true
		p.e.journal.killed()
		p.cancel()
	}
}

// written has to be called after each write to the disk, in do.
func (p *simProgram) written() {
	if p.e.crashAfter == 0 {
		return
	}
	if p.e.crashAfter--; p.e.crashAfter == 0 {
		p.kill()
		runtime.Goexit()
	}
}

func (p *simProgram) sleep(d time.Duration) {
	select {
	case <-time.After(d):
	case <-p.ctx.Done():
		runtime.Goexit()
	}
}

// recover puts in order what the last program has left behind.
func (p *simProgram) recover() {
	disk := p.e.disk
	for _, id := range sortedKeys(disk.commands) {
		c := disk.commands[id]
		if c.result != nil {
			continue
		}
		// Only the turn itself shows that its prompt had been carried out.
		if mark := disk.markOf(c.turnID); mark != nil {
			p.finish(id, protocol.PromptResult{NativeSessionID: mark.nativeSessionID})
		} else {
			p.refuse(id, protocol.ErrorCodeCommandResultUnknown)
		}
	}
	for _, sessionID := range sortedKeys(disk.marks) {
		p.endInterrupted(sessionID, disk.marks[sessionID])
	}
}

func (p *simProgram) endInterrupted(sessionID string, mark *simMark) {
	for _, m := range mark.said { // a second time, if only the note about it is missing
		if !m.noted {
			p.record(sessionID, mark.turnID, "agent_message", m.nativeID, protocol.AgentMessageBody{Text: m.text})
			m.noted = true
			p.written()
		}
	}
	for len(mark.approvals) > 0 {
		p.resolve(sessionID, mark, mark.approvals[0], "", protocol.ApprovalResolvedBody{Outcome: protocol.ApprovalResolvedBodyOutcomeExpired})
	}
	p.endTurn(sessionID, mark, protocol.TurnEndBody{Reason: protocol.TurnEndReasonInterrupted})
}
