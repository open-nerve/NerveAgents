//go:build integration

package app

import (
	"context"
	"fmt"
	"math/rand/v2"
	"slices"
	"sync/atomic"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// What has to have happened in thirty rounds. The aims see to most of it, and to the rest
// the general faults, each of which comes about seven times.
const (
	edgeLostRecords   = "a connection of the edge program ended with records that were not confirmed"
	edgeLostResult    = "a connection of the edge program ended with a result that was not confirmed"
	edgeLostCommand   = "a connection of the edge program ended with a command that had no result"
	edgeLostApproval  = "a connection of the edge program ended with an approval open"
	killedRecords     = "the edge program was killed with records that were not confirmed"
	killedCommand     = "the edge program was killed with a command that had no result"
	killedTurn        = "the edge program was killed during a turn"
	killedApproval    = "the edge program was killed with an approval open"
	halfToEdge        = "a message for the edge program arrived in part"
	halfFromEdge      = "a message of the edge program was cut in two"
	commandSlow       = "a command was still being carried out when the machine was back"
	commandTwice      = "a command arrived twice"
	commandLate       = "a command has not reached the machine in time"
	commandUnknown    = "nobody knows what has become of a command"
	crashed           = "the server crashed"
	crashedInTx       = "the server crashed in the middle of a transaction"
	crashedNotSent    = "the server crashed with a command stored and not sent"
	crashedNoResult   = "the server crashed with a command sent and no result of it"
	crashedApproval   = "the server crashed with an approval open"
	stopped           = "the server was stopped with almost no grace"
	stoppedWaiting    = "the server was stopped while a request waited for the machine"
	pageLost          = "a page has lost its connection"
	pageLostAnswer    = "a page has lost its connection before the answer to a subscription"
	pageHalf          = "a request of a page was cut in two"
	requestNoAnswer   = "a request had no answer, and was repeated until there was one"
	requestFailed     = "a request was answered with a 500, as the server was stopping or had lost the database"
	databaseTools     = "the server lost its connection while storing a tool"
	databaseLinks     = "the server lost its connection while linking an approval"
	databaseTotals    = "the server lost its connection while counting segment members"
	replayedTools     = "a tool batch was lost and sent again"
	crossSegment      = "a linked card and its call survived in separate segments"
	databaseRecords   = "the server lost its connection to the database while it stored records"
	databaseResult    = "the server lost its connection to the database while it stored a result"
	databaseCommand   = "the server lost its connection to the database while it stored a command"
	databaseAnswer    = "the server lost its connection to the database while it stored the answer to a request"
	databaseCommit    = "the server lost its connection to the database during the commit of a prompt, which was carried out"
	databaseOption    = "the server lost its connection to the database when an option was changed, but before it had answered"
	optionLate        = "the edge program had reported that an option cannot be changed, and then the agent did it"
	databaseGone      = "the server lost its database during a commit, and had to say that nobody knows what has become of it"
	databaseBroken    = "the server lost a connection to the database"
	requestUnknown    = "the answer to a request was that nobody knows"
	refusedFaster     = "an operation was refused, as another was faster"
	refusedOffline    = "an operation was refused, as the machine was offline"
	deletedDuringTurn = "a session was deleted during a turn"
	deletedWhileAway  = "a session was deleted while the machine was away"
)

var mustHappen = []string{
	edgeLostRecords, edgeLostResult, edgeLostCommand, edgeLostApproval, killedRecords, killedCommand, killedTurn, killedApproval,
	halfToEdge, halfFromEdge, commandSlow, commandTwice, commandLate, commandUnknown, optionLate,
	crashed, crashedInTx, crashedNotSent, crashedNoResult, crashedApproval, stopped, stoppedWaiting,
	databaseTools, databaseLinks, databaseTotals, replayedTools, crossSegment,
	databaseRecords, databaseResult, databaseCommand, databaseAnswer, databaseCommit, databaseOption, databaseGone, databaseBroken,
	pageLost, pageLostAnswer, pageHalf, requestNoAnswer, requestUnknown,
	refusedFaster, refusedOffline, deletedDuringTurn, deletedWhileAway,
}

// aim is what a round wants to happen in any case. It is set up when the tabs begin to
// work, and they do what it needs until it has happened.
type aim struct {
	what    string // one of the constants above
	needs   string // the kind of operation without which it cannot happen
	times   int    // how often it is to happen, if that is more than once
	set     func(r *round)
	hits    int
	reached atomic.Bool
}

// often is for what does not always leave a trace: the records that a faulty server has
// lost can be those of a session that is deleted later.
const often = 3

// breakAt has the connection to the database break so many times, at some of the
// statements for which the trap is.
func (r *round) breakAt(times int, t trap) {
	for i := range times {
		one := t
		one.breaks, one.statements = true, 3*i
		r.server.set(&one)
	}
}

// ambush is asked about every message to the edge program until the aim is reached, and
// decides what becomes of it.
type ambush func(m protocol.CenterToEdge) testutil.SimDelivery

func aims() []*aim {
	crash := ending{crash: true}
	return []*aim{
		{what: crashedNotSent, needs: doAsk, set: func(r *round) {
			r.server.set(&trap{ending: crash, prompt: true, answered: true})
		}},
		{what: crashedNoResult, needs: doAsk, set: func(r *round) {
			r.ambush = onCommand(func() { r.server.end(crash) })
		}},
		{what: crashedApproval, needs: doAsk, set: func(r *round) {
			r.ambush = r.onOpenApproval(func() { r.server.end(crash) })
		}},
		{what: stoppedWaiting, needs: doWaitFor, set: func(r *round) {
			grace := time.Duration(r.seed%4) * time.Millisecond
			r.ambush = func(m protocol.CenterToEdge) testutil.SimDelivery {
				if isCommand(m, protocol.CommandKindCheckDir, protocol.CommandKindListOptions, protocol.CommandKindSetOption) {
					before := r.server.url("")
					if r.server.end(ending{grace: grace}) {
						r.happened(stoppedWaiting)
					}
					for r.going() && r.server.url("") == before { // the machine is slow
						time.Sleep(time.Millisecond)
					}
				}
				return testutil.Delivered
			}
		}},
		{what: edgeLostCommand, needs: doAsk, set: func(r *round) {
			r.ambush = onCommand(func() { r.wire.Cut(0, 0) })
		}},
		{what: commandSlow, needs: doAsk, set: func(r *round) { r.slow = &slow{} }},
		{what: edgeLostRecords, needs: doAsk, set: func(r *round) {
			r.ambush = func(m protocol.CenterToEdge) testutil.SimDelivery { return lostIf[*protocol.RecordsAck](m) }
		}},
		{what: edgeLostResult, needs: doAsk, set: func(r *round) {
			r.ambush = func(m protocol.CenterToEdge) testutil.SimDelivery { return lostIf[*protocol.CommandResultAck](m) }
		}},
		{what: halfToEdge, needs: doAsk, set: func(r *round) {
			r.ambush = func(protocol.CenterToEdge) testutil.SimDelivery {
				// In front of a message are up to 4 bytes of the web socket. If it breaks
				// among those, nobody can tell that there was a message.
				r.wire.Cut(5+int(r.seed%15), testutil.Unbroken) //nolint:gosec // it is small
				return testutil.Delivered
			}
		}},
		{what: halfFromEdge, needs: doAsk, set: func(r *round) {
			r.ambush = func(protocol.CenterToEdge) testutil.SimDelivery {
				if r.wire.Split() > 0 {
					r.reached(halfFromEdge)
				} else {
					r.wire.Cut(testutil.Unbroken, 1+int(r.seed%60)) //nolint:gosec // it is small
				}
				return testutil.Delivered
			}
		}},
		{what: commandUnknown, needs: doAsk, set: func(r *round) { // which includes killedCommand
			r.ambush = onCommand(func() { r.edge.KillAfter(1) }) // which is to note that it has the command
		}},
		{what: killedApproval, needs: doAsk, set: func(r *round) {
			r.ambush = r.onOpenApproval(func() { r.edge.Kill() })
		}},
		{what: commandLate, needs: doAsk, times: 2 * often, set: func(r *round) {
			var commands atomic.Int64
			r.ambush = func(m protocol.CenterToEdge) testutil.SimDelivery {
				if !isCommand(m, ofSessions...) {
					return testutil.Delivered
				}
				r.server.ahead.Add(int64(31 * time.Second)) // which is more than a command has
				if commands.Add(1)%2 == 1 {
					return testutil.Delivered // only its result comes too late, and still counts
				}
				return testutil.Lost
			}
		}},
		{what: databaseRecords, needs: doAsk, times: 2 * often, set: func(r *round) {
			// It comes after the new records, but also when all of them were there already, so
			// that nothing gets lost.
			r.breakAt(2*often, trap{named: "SetLastSeq"})
		}},
		{what: databaseResult, needs: doAsk, times: often, set: func(r *round) { r.breakAt(often, trap{named: "FinishCommand"}) }},
		{what: databaseCommit, needs: doAsk, times: often, set: func(r *round) { r.breakAt(often, trap{prompt: true, answered: true}) }},
		{what: databaseOption, needs: doOption, times: often, set: func(r *round) {
			r.ambush = func(m protocol.CenterToEdge) testutil.SimDelivery {
				if isCommand(m, protocol.CommandKindSetOption) { // so the server is going to read the session
					r.server.set(&trap{breaks: true, named: "GetSessionWithTurn", alone: true})
				}
				return testutil.Delivered
			}
		}},
		{what: databaseCommand, needs: doAsk, times: often, set: func(r *round) { r.breakAt(often, trap{named: "CreateCommand"}) }},
		{what: databaseAnswer, needs: doAsk, times: often, set: func(r *round) { r.breakAt(often, trap{named: "StoreIdempotentAnswer"}) }},
		{what: pageLostAnswer, set: func(r *round) {
			p := r.tabs()[r.seed%3]
			p.cutAnswer.Store(true)
			p.wire.Cut(0, 0)
		}},
		{what: requestNoAnswer, needs: doAsk, set: func(r *round) { r.users[r.seed%2].cutHTTP.Store(true) }},
		{what: pageHalf, needs: doAsk, set: func(r *round) {
			p := r.users[r.seed%2]
			p.breakNext(testutil.Unbroken, 1+int(r.seed%200)) //nolint:gosec // it is small
		}},
		{what: deletedWhileAway, needs: doDelete, set: func(*round) {}}, // see tab.act
		{what: killedRecords, needs: doAsk, times: often, set: func(r *round) {
			var prompts atomic.Int64
			r.ambush = func(m protocol.CenterToEdge) testutil.SimDelivery {
				if isCommand(m, protocol.CommandKindPrompt) {
					// The first writes are about the command and the turn, and then come the
					// records. So the latest one has not been sent when the program ends.
					r.edge.KillAfter(4 + int(prompts.Add(1)%5))
				}
				return testutil.Delivered
			}
		}},
		{what: databaseGone, needs: doAsk, times: 2, set: func(r *round) {
			// All of them are too long to find out what has become of the commit.
			for i, outage := range []time.Duration{2, 4, 2} {
				carriedOut := uint64(i) != r.seed%2 //nolint:gosec // it is small
				r.server.set(&trap{breaks: true, prompt: true, answered: carriedOut, outage: outage * shortCommit})
			}
		}},
		{what: optionLate, needs: doOption, times: often, set: func(*round) {}}, // see answers
		{what: databaseTools, needs: doAsk, set: func(r *round) { r.breakAt(1, trap{named: "StoreToolCall"}) }},
		{what: databaseLinks, needs: doAsk, set: func(r *round) { r.breakAt(1, trap{named: "LinkApproval"}) }},
		{what: databaseTotals, needs: doAsk, set: func(r *round) { r.breakAt(1, trap{named: "AddToSegment"}) }},
		{what: replayedTools, needs: doAsk, set: func(r *round) {
			r.ambush = func(m protocol.CenterToEdge) testutil.SimDelivery {
				if _, ok := m.(*protocol.RecordsAck); ok {
					r.mu.Lock()
					tools := len(r.confirmations) > 0 && r.confirmations[len(r.confirmations)-1].tools
					r.mu.Unlock()
					if tools {
						return testutil.Lost
					}
				}
				return testutil.Delivered
			}
		}},
	}
}

func lostIf[T protocol.CenterToEdge](m protocol.CenterToEdge) testutil.SimDelivery {
	if _, ok := m.(T); ok {
		return testutil.Lost
	}
	return testutil.Delivered
}

var ofSessions = []protocol.CommandKind{
	protocol.CommandKindPrompt, protocol.CommandKindCancel, protocol.CommandKindAnswerApproval, protocol.CommandKindSetOption,
}

func isCommand(m protocol.CenterToEdge, kinds ...protocol.CommandKind) bool {
	c, ok := m.(*protocol.Command)
	return ok && slices.Contains(kinds, c.Kind)
}

func onCommand(do func()) ambush {
	return func(m protocol.CenterToEdge) testutil.SimDelivery {
		if isCommand(m, ofSessions...) {
			do()
		}
		return testutil.Delivered
	}
}

// onOpenApproval does something as soon as an approval is open and there are records that
// are not confirmed.
func (r *round) onOpenApproval(do func()) ambush {
	return func(protocol.CenterToEdge) testutil.SimDelivery {
		if state := r.edge.State(); len(state.Approvals) > 0 && len(state.Unconfirmed) > 0 {
			do()
		}
		return testutil.Delivered
	}
}

// slow is a command that takes until the machine has lost its connection and is back.
type slow struct {
	id string // or nothing, before there is one
}

// work is called when the edge program is busy with a command.
func (r *round) work(ctx context.Context, c *protocol.Command) {
	r.mu.Lock()
	s := r.slow
	mine := s != nil && s.id == ""
	if mine {
		s.id = c.CommandID
	}
	r.mu.Unlock()
	if !mine {
		return
	}
	r.wire.Cut(0, 0)
	for ctx.Err() == nil && r.going() {
		if slices.Contains(r.edge.Journal().Running, c.CommandID) {
			r.happened(commandSlow)
			return
		}
		r.mu.Lock()
		over := r.slow != s // the faults are over
		r.mu.Unlock()
		if over {
			return
		}
		time.Sleep(time.Millisecond)
	}
}

// answers decides when the agent answers that is to change an option.
func (r *round) answers(c *protocol.Command) testutil.SimAnswer {
	r.mu.Lock()
	aiming := r.aim != nil && r.aim.what == optionLate && !r.aim.reached.Load()
	if r.lateness == nil || !aiming && r.lateness.IntN(4) > 0 {
		r.mu.Unlock()
		return testutil.InTime
	}
	answer := []testutil.SimAnswer{testutil.LateAndChanged, testutil.LateAndRefused}[r.lateness.IntN(2)]
	r.gaveUp[c.CommandID] = true
	r.mu.Unlock()
	r.note("the edge program gives up waiting for the agent: command %s, changed later: %v", r.short(c.CommandID), answer == testutil.LateAndChanged)
	if answer == testutil.LateAndChanged {
		r.reached(optionLate)
	}
	return answer
}

// lateChanges returns the commands that the edge program had given up when they took effect.
func (r *round) lateChanges(journal testutil.SimJournal) (ids []string) {
	for _, d := range journal.Done {
		if r.gaveUp[d.CommandID] {
			ids = append(ids, d.CommandID)
		}
	}
	return ids
}

// happened counts something, and notes whether it is what the round aims at.
func (r *round) happened(what string) {
	r.tally.add(what)
	r.reached(what)
}

func (r *round) reached(what string) {
	if r.aim == nil || r.aim.what != what {
		return
	}
	r.mu.Lock()
	r.aim.hits++
	enough := r.aim.hits >= r.aim.times
	r.mu.Unlock()
	if enough && !r.aim.reached.Swap(true) {
		r.note("the aim is reached")
	}
}

// receive decides what becomes of a message to the edge program.
func (r *round) receive(m protocol.CenterToEdge) testutil.SimDelivery {
	r.mu.Lock()
	ambush, lose, repeat := r.ambush, false, false
	switch m := m.(type) {
	case *protocol.RecordsAck, *protocol.CommandResultAck:
		lose, r.lose = r.lose, false
	case *protocol.Command:
		if repeat, r.repeat = r.repeat, false; repeat {
			r.repeated[m.CommandID] = true
		}
	}
	r.mu.Unlock()
	switch {
	case lose:
		return testutil.Lost
	case repeat:
		r.happened(commandTwice)
		return testutil.Repeated
	case ambush != nil && !r.aim.reached.Load():
		return ambush(m)
	default:
		return testutil.Delivered
	}
}

// interrupted is told what the end of a connection of the edge program, or of the program
// itself, has interrupted.
func (r *round) interrupted(i testutil.SimInterrupted) {
	r.note("the edge program: %+v", i)
	happened := func(n int, lost, killed string) {
		switch {
		case n == 0:
		case i.Killed && killed != "":
			r.happened(killed)
		case !i.Killed && lost != "":
			r.happened(lost)
		}
	}
	happened(i.Records, edgeLostRecords, killedRecords)
	happened(i.Results, edgeLostResult, "")
	happened(i.Commands, edgeLostCommand, killedCommand)
	happened(i.Approvals, edgeLostApproval, killedApproval)
	happened(i.Turns, "", killedTurn)
	if i.Half {
		r.happened(halfToEdge)
	}
}

// ended is told that the server is ending.
func (r *round) ended(e ending) {
	if e.last {
		return
	}
	if !e.crash {
		r.happened(stopped)
		return
	}
	r.happened(crashed)
	state := r.edge.State()
	if state.Commands+state.Results > 0 {
		r.happened(crashedNoResult)
	}
	if len(state.Approvals) > 0 {
		r.happened(crashedApproval)
	}
}

// trapped is told that a trap has ended the server.
func (r *round) trapped(t trap, inTx bool) {
	if t.crash && t.prompt {
		r.happened(crashedNotSent)
	}
	if t.crash && inTx {
		r.happened(crashedInTx)
	}
}

// databaseBroke is told that a trap has broken a connection to the database.
func (r *round) databaseBroke(t trap) {
	if t.prompt && t.outage == 0 {
		r.happened(databaseCommit)
	}
	switch t.named {
	case "StoreToolCall":
		r.happened(databaseTools)
	case "LinkApproval":
		r.happened(databaseLinks)
	case "AddToSegment":
		r.happened(databaseTotals)
	case "SetLastSeq":
		r.happened(databaseRecords)
	case "FinishCommand":
		r.happened(databaseResult)
	case "CreateCommand":
		r.happened(databaseCommand)
	case "StoreIdempotentAnswer":
		r.happened(databaseAnswer)
	case "GetSessionWithTurn":
		r.happened(databaseOption)
	}
	r.happened(databaseBroken)
}

// fault is something that goes wrong during the work, whatever the round aims at.
type fault struct {
	what   string
	strike func(r *round)
}

// faults returns one of each kind, with other numbers each time.
func faults(rnd *rand.Rand) []fault {
	few, some, many := 1+rnd.IntN(12), rnd.IntN(60), rnd.IntN(4000)
	grace := time.Duration(rnd.IntN(5)) * time.Millisecond
	answered := rnd.IntN(2) == 0
	user, page := rnd.IntN(2), rnd.IntN(3)
	return []fault{
		{fmt.Sprintf("the connection of the edge program breaks after %d bytes to it", many/8), func(r *round) { r.wire.Cut(many/8, testutil.Unbroken) }},
		{fmt.Sprintf("the connection of the edge program breaks after %d bytes from it", many), func(r *round) { r.wire.Cut(testutil.Unbroken, many) }},
		{fmt.Sprintf("the edge program is killed after %d writes", few), func(r *round) { r.edge.KillAfter(few) }},
		{"a confirmation is lost", func(r *round) { r.operated(func() { r.lose = true }) }},
		{"a command takes until the machine has lost its connection and is back", func(r *round) { r.operated(func() { r.slow = &slow{} }) }},
		{"a command arrives twice", func(r *round) { r.operated(func() { r.repeat = true }) }},
		{fmt.Sprintf("the machine is away for %d ms", some/2), func(r *round) { r.goAway(time.Duration(some/2)*time.Millisecond, 0) }},
		{"the machine is away until its commands are too late", func(r *round) { r.goAway(time.Duration(few)*time.Millisecond, 31*time.Second) }},
		{fmt.Sprintf("the server crashes after %d statements, answered: %v", some, answered), func(r *round) {
			r.server.set(&trap{ending: ending{crash: true}, statements: some, answered: answered})
		}},
		{fmt.Sprintf("the server crashes after %d statements, answered: %v", some/4, !answered), func(r *round) {
			r.server.set(&trap{ending: ending{crash: true}, statements: some / 4, answered: !answered})
		}},
		{fmt.Sprintf("the server loses a connection to the database after %d statements", some), func(r *round) {
			r.server.set(&trap{breaks: true, statements: some})
		}},
		{fmt.Sprintf("the server does not get the answer of the database to a statement after %d others", some), func(r *round) {
			r.server.set(&trap{breaks: true, statements: some, answered: true})
		}},
		{fmt.Sprintf("the server stops within %v after %d statements", grace, some), func(r *round) {
			r.server.set(&trap{ending: ending{grace: grace}, statements: some, answered: answered})
		}},
		{fmt.Sprintf("the connection of %d breaks after %d bytes to it", page, many), func(r *round) { r.tabs()[page].wire.Cut(many, testutil.Unbroken) }},
		{fmt.Sprintf("the answer to the next request of %d is lost", user), func(r *round) { r.users[user].cutHTTP.Store(true) }},
		{fmt.Sprintf("the next connection of %d breaks after %d bytes from it", user, many/10), func(r *round) { r.users[user].breakNext(testutil.Unbroken, many/10) }},
	}
}

// goAway takes the machine off the network for a while.
func (r *round) goAway(d, ahead time.Duration) {
	r.away.Store(true)
	r.wire.Cut(0, 0)
	r.absences.Go(func() {
		time.Sleep(d)
		r.server.ahead.Add(int64(ahead))
		r.away.Store(false)
	})
}

// shortCommit is how long a server has for a commit, and for finding out what has become
// of it, if its round aims at databaseGone. Longer than anything takes while the database
// is there, also on a machine that is busy with other things.
const shortCommit = time.Second

func aimOf(seed uint64) *aim {
	all := aims()
	return all[seed%uint64(len(all))]
}

// makePlan decides what happens in the round. In thirty rounds with seeds that follow each
// other, each aim has its turn, and each fault about seven times.
func (r *round) makePlan() {
	rnd := r.chance(4)
	r.aim = aimOf(r.seed)
	r.faults, r.prepared = map[int]fault{}, r.operating
	const each = 4
	for i := range uint64(each) {
		list := faults(rnd)
		f := list[(r.seed*each+i+r.seed/uint64(len(list)))%uint64(len(list))]
		at := r.prepared + 2 + rnd.IntN(budget-2)
		for r.faults[at].strike != nil {
			at++
		}
		r.faults[at] = f
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.aim.set(r)
}
