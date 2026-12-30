//go:build integration

package app

import (
	"context"
	"fmt"
	"maps"
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// TestRandom has two pages, which work at the same time, one that only watches, and a
// simulated edge program use a whole server, while connections break and programs are
// killed in the middle of everything. It tests two promises: no record is lost or stored
// twice, and no operation of the user takes effect twice.
//
// It runs many rounds, each with a server and a database of its own:
//
//   - The tabs do some operations, see tab.act. Meanwhile there are faults: some general
//     ones, see faults, and one that the round aims at, see aims. Which ones, and when,
//     is the plan of the round.
//   - The faults stop, and everything comes to rest. That is a state, not a time.
//   - All is compared: what the edge program has written and carried out, the database,
//     what the pages show, what the user was told, and the log. See the functions check….
//   - Without any faults, each session has one more turn, and all is compared again.
//
// The seed of a round decides about everything that the test chooses: the plan, the
// operations, the behaviour of the agents, and after how many bytes, statements or writes
// something breaks. It does not decide in which order the goroutines run, so a round that
// has failed may have to be repeated a few times. If it fails, its output has the command
// for that.
//
// Without further ado it runs the same thirty rounds each time. NA_RANDOM_ROUNDS sets
// another number, and takes the first seed from the clock, unless NA_RANDOM_SEED has it.
func TestRandom(t *testing.T) {
	const usual = 30
	first, rounds := uint64(1), usual
	if text := os.Getenv("NA_RANDOM_ROUNDS"); text != "" {
		n, err := strconv.Atoi(text)
		if err != nil || n < 1 {
			t.Fatalf("NA_RANDOM_ROUNDS is not a number of rounds: %q", text)
		}
		first, rounds = uint64(time.Now().Unix()), n //nolint:gosec // after 1970
	}
	if text := os.Getenv("NA_RANDOM_SEED"); text != "" {
		n, err := strconv.ParseUint(text, 10, 63)
		if err != nil {
			t.Fatalf("NA_RANDOM_SEED is not a seed: %q", text)
		}
		first = n
	}
	t.Logf("%d rounds, the first seed is %d", rounds, first)

	log, tally := captureRounds(t), newTally()
	began := time.Now()
	t.Run("round", func(t *testing.T) {
		for i := range rounds {
			seed := first + uint64(i) //nolint:gosec // not negative
			t.Run(fmt.Sprint(seed), func(t *testing.T) {
				t.Parallel() // so there are as many at the same time as there are processors
				newRound(t, seed, log, tally).run()
			})
		}
	})
	t.Logf("%d rounds have taken %v. This has happened:\n%s", rounds, time.Since(began).Round(time.Second), tally)
	if rounds >= usual {
		for _, what := range mustHappen {
			assert.NotZero(t, tally.count(what), "it has never happened that %s", what)
		}
	}
	log.checkRest(t)
	for _, prefix := range []string{
		"internal/app.(*App)", "internal/app.(*restless)", "internal/app.(*tab)", "internal/app.every",
		"internal/commands.", "internal/edgegw.", "internal/idempotency.", "internal/live.", "internal/machines.",
		"internal/sessions.", "internal/store.", "internal/webws.",
		"internal/testutil.(*SimEdge)", "internal/testutil.(*simProgram)", "internal/testutil.(*client)",
	} {
		testutil.NothingRunning(t, prefix)
	}
}

// tally counts what has really happened in all rounds, not what was tried.
type tally struct {
	mu     sync.Mutex
	counts map[string]int
}

func newTally() *tally { return &tally{counts: map[string]int{}} }

func (y *tally) add(what string) { y.addSome(what, 1) }

func (y *tally) addSome(what string, n int) {
	y.mu.Lock()
	defer y.mu.Unlock()
	if n > 0 {
		y.counts[what] += n
	}
}

func (y *tally) count(what string) int {
	y.mu.Lock()
	defer y.mu.Unlock()
	return y.counts[what]
}

func (y *tally) String() string {
	y.mu.Lock()
	defer y.mu.Unlock()
	var lines []string
	for _, what := range slices.Sorted(maps.Keys(y.counts)) {
		lines = append(lines, fmt.Sprintf("%7d × %s", y.counts[what], what))
	}
	return strings.Join(lines, "\n")
}

// round is one round. Everything in it that is done by chance has a source of its own, so
// that it does not depend on what the others do meanwhile.
type round struct {
	t     *testing.T
	seed  uint64
	log   *roundsLog
	tally *tally
	began time.Time
	ctx   context.Context // ends when the round has taken far too long

	server           *restless
	edge             *testutil.SimEdge
	wire             *testutil.BreakingNetwork // of the edge program
	away             atomic.Bool               // the edge program cannot reach the server
	absences         sync.WaitGroup            // of the machine, that are not over yet
	users            []*tab
	watcher          *tab
	machine, project string

	aim    *aim
	faults map[int]fault // by the number of the operation with which they come

	positions     map[written]protocol.PositiveLong // original positions, retained for the second check
	confirmations []ackRange                        // under mu, including acknowledgements lost on the way

	mu         sync.Mutex
	notes      []*note
	operations []*operation
	operating  int                              // the number of the latest operation
	moments    int                              // see moment
	prepared   int                              // how many there were before the work
	ambush     ambush                           // or nil
	outcomes   map[string]protocol.CommandState // that a page was told, by command
	names      map[string]string                // of the sessions, in the notes
	removed    map[string]bool                  // sessions that the user has deleted
	skipped    map[written]bool                 // records that the server must have skipped
	repeated   map[string]bool                  // the commands that the test itself has repeated
	lose       bool                             // the next confirmation is lost
	repeat     bool                             // the next command arrives twice
	slow       *slow                            // or nil
	lateness   *rand.Rand                       // decides which agents answer too late, until the faults are over
	gaveUp     map[string]bool                  // the commands of which the edge program did not wait for the answer
}

const enough = 1 * time.Minute // for a round, on a machine that does a lot of other things too

func newRound(t *testing.T, seed uint64, log *roundsLog, tally *tally) *round {
	r := &round{
		t: t, seed: seed, log: log, tally: tally, began: time.Now(), wire: &testutil.BreakingNetwork{},
		outcomes: map[string]protocol.CommandState{}, names: map[string]string{}, removed: map[string]bool{},
		repeated: map[string]bool{}, gaveUp: map[string]bool{}, positions: map[written]protocol.PositiveLong{},
	}
	r.lateness = r.chance(5)
	var cancel context.CancelFunc
	r.ctx, cancel = context.WithTimeout(context.Background(), enough)
	t.Cleanup(cancel)
	t.Cleanup(func() {
		if t.Failed() {
			for _, l := range r.server.all {
				for _, line := range log.take(l.name()) {
					if !l.explains(line, r.skipped) {
						r.notes = append(r.notes, &note{at: line.time, text: fmt.Sprintf("server %d has logged: %s", l.number, line.text)})
					}
				}
			}
			t.Logf("Repeat this round with:\n  cd server && NA_RANDOM_SEED=%d NA_RANDOM_ROUNDS=1 go test -race -tags integration -run TestRandom ./internal/app\n"+
				"What has happened, with the time in milliseconds:\n%s", seed, r.protocol())
		}
	})
	log.settled(t, fmt.Sprint(seed), func() { r.happened(databaseGone) })
	r.server = newRestless(r)
	return r
}

// chance returns a source of random numbers for one purpose.
func (r *round) chance(purpose uint64) *rand.Rand { return rand.New(rand.NewPCG(r.seed, purpose)) }

func (r *round) run() {
	r.prepare()
	r.note("--- the tabs begin to work. The aim: %s", r.aim.what)
	r.useAll()
	r.note("--- the faults are over")
	r.heal()
	r.rest()
	r.check()
	if r.t.Failed() {
		return // more would only confuse
	}
	r.note("--- once more without faults")
	r.calm()
	r.rest()
	r.check()
	r.askAgain()
	r.finish()
}

func (r *round) prepare() {
	t := r.t
	r.users = []*tab{r.newTab("tab1", 1), r.newTab("tab2", 2)}
	r.watcher = r.newTab("watcher", 3)
	var credential string
	r.machine, credential = r.users[0].b.Enroll("secret-host")
	r.log.keepSecret(t, credential)
	for _, p := range r.tabs() {
		r.log.keepSecret(t, strings.TrimPrefix(p.b.Header().Get("Cookie"), "na_session="))
	}
	r.edge = testutil.NewSimEdge(t, testutil.SimEdgeOptions{
		MachineID: r.machine, Credential: credential, HTTP: r.wire.Client(), Seed: r.seed,
		URL: func() string {
			if r.away.Load() {
				return ""
			}
			return r.server.url("/edge/ws")
		},
		ObserveAck: r.observeAck,
		Plan:       r.planTurn, Receive: r.receive, Work: r.work, Answers: r.answers, Interrupted: r.interrupted,
	})
	r.until("the machine is online", func() string {
		r.users[0].pump()
		return missing(r.users[0].machines[r.machine].Status == protocol.MachineStateOnline, "that")
	})
	added := testutil.Decode[protocol.Project](t, r.users[0].b.Send("POST", "/machines/"+r.machine+"/projects", `{"path":"/secret/place"}`))
	r.project = added.ID
	for range 2 {
		r.users[0].pump()
		r.users[0].do(doCreate, nil)
	}
	for _, p := range r.tabs() {
		r.until(p.name+" shows the sessions", func() string { p.pump(); return missing(p.choose("") != nil, "a session") })
	}
	r.makePlan()
}

// planTurn is testutil.PlanTurn, but where the text asks for it, the agent asks first.
func (r *round) planTurn(text string) testutil.SimPlan {
	plan := testutil.PlanTurn(r.seed, text)
	if strings.Contains(text, "ask me") {
		plan.Refuse = ""
		plan.Steps = append([]testutil.SimStep{testutil.SimLinkedTools}, plan.Steps...)
	}
	return plan
}

func (r *round) tabs() []*tab { return append(slices.Clone(r.users), r.watcher) }

const budget = 24 // operations of a round

// useAll has the tabs work until they have done enough, and what the round aims at has
// happened.
func (r *round) useAll() {
	watching, stop := context.WithCancel(r.ctx)
	var watcher, users sync.WaitGroup
	watcher.Go(func() {
		for watching.Err() == nil {
			select {
			case <-r.watcher.pump():
			case <-watching.Done():
			}
		}
	})
	for _, p := range r.users {
		users.Go(func() {
			for n := r.done(); r.going() && (n < budget || n < 20*budget && !r.aim.reached.Load()); n = r.done() {
				wanted := ""
				if n > budget/4 && !r.aim.reached.Load() && p.rnd.IntN(3) > 0 {
					wanted = r.aim.needs
				}
				p.act(wanted)
			}
		})
	}
	users.Wait()
	stop()
	watcher.Wait()
	if r.aim.reached.Load() {
		r.tally.add("(the round has reached its aim)")
	}
}

// done returns how many operations of the work have begun.
func (r *round) done() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.operating - r.prepared
}

// number begins an operation, and with it the faults that are planned for it.
func (r *round) number() int {
	r.mu.Lock()
	r.operating++
	n := r.operating
	f := r.faults[n]
	r.mu.Unlock()
	if f.strike != nil {
		r.note("fault: %s", f.what)
		f.strike(r)
	}
	return n
}

// heal ends all faults.
func (r *round) heal() {
	r.absences.Wait()
	r.server.removeTraps()
	r.edge.KillAfter(0)
	r.mu.Lock()
	r.ambush, r.lose, r.repeat, r.slow, r.lateness, r.faults = nil, false, false, nil, nil, nil
	r.mu.Unlock()
	r.wire.Limit(nil)
	r.wire.Cut(testutil.Unbroken, testutil.Unbroken) // what was to break after so many bytes does not
	for _, p := range r.tabs() {
		p.wire.Limit(nil)
		p.wire.Cut(testutil.Unbroken, testutil.Unbroken)
		p.cutAnswer.Store(false)
		p.cutHTTP.Store(false)
	}
}

// calm gives each session one more turn, in which everything goes well.
func (r *round) calm() {
	for i, id := range slices.Sorted(maps.Keys(r.watcher.sessions)) {
		p := r.users[i%2]
		idle := func() string {
			p.pump()
			s := p.shown[id]
			for _, approval := range s.pending() {
				if o := p.do(doAnswer, s); o.refused() && o.code != protocol.ErrorCodeApprovalNotPending {
					r.t.Errorf("%s was refused: %s", o, o.answer)
				}
				r.until("the answer has arrived", func() string {
					p.pump()
					return missing(!slices.Contains(s.pending(), approval), "the end of the approval "+approval)
				})
			}
			return missing(p.sessions[id].CurrentTurn == nil, "the end of the turn")
		}
		r.until("the turn ends", idle)
		if o := p.do(doAsk, p.shown[id]); !o.succeeded() {
			r.t.Errorf("%s was refused: %s", o, o.answer)
		}
		r.until("the turn begins", func() string {
			p.pump()
			return missing(p.sessions[id].CurrentTurn != nil || len(p.shown[id].pending()) > 0, "the turn")
		})
		r.until("the turn ends", idle)
	}
}

// finish ends everything, and has a last look at the log.
func (r *round) finish() {
	r.edge.Stop()
	for _, p := range r.tabs() {
		p.ws.Close()
	}
	r.server.close(ending{grace: 5 * time.Second})
	r.server.checkLog(r.log, r.skipped)
	r.tally.addSome(halfFromEdge, r.wire.Split())
	r.tally.addSome(optionLate, len(r.lateChanges(r.edge.Journal())))
	for _, p := range r.tabs() {
		r.tally.addSome(pageHalf, p.wire.Split())
	}
}

func (r *round) going() bool { return r.ctx.Err() == nil }

// until waits for a state. look says what is missing, or nothing. It is for the goroutine
// of the test.
func (r *round) until(what string, look func() (missing string)) {
	r.t.Helper()
	if left := r.waitFor(look); left != "" {
		r.t.Fatalf("this has not happened: %s. What is missing:\n%s", what, left)
	}
}

// waitFor is until for the others. It returns what is still missing when the round has
// taken too long.
func (r *round) waitFor(look func() string) (missing string) {
	for {
		now := look()
		switch {
		case now == "":
			return ""
		case !r.going() && missing != "":
			return missing // now there are no more answers, so that everything is missing
		case !r.going():
			return now
		}
		missing = now
		time.Sleep(time.Millisecond)
	}
}

func missing(there bool, what string) string {
	if there {
		return ""
	}
	return what
}

// pause is for whoever tries again.
func (r *round) pause(rnd *rand.Rand) {
	select {
	case <-time.After(time.Duration(1+rnd.IntN(3)) * time.Millisecond):
	case <-r.ctx.Done():
	}
}

// note is a line of the protocol of a round.
type note struct {
	at, latest time.Time
	text       string
	again      int // how often the same has happened soon after
}

func (r *round) note(format string, args ...any) {
	text, now := fmt.Sprintf(format, args...), time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	// What happens again and again, such as attempts to connect, would hide the rest.
	for _, n := range r.notes[max(0, len(r.notes)-4):] {
		if n.text == text {
			n.again++
			n.latest = now
			return
		}
	}
	r.notes = append(r.notes, &note{at: now, text: text})
}

func (r *round) protocol() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	slices.SortStableFunc(r.notes, func(a, b *note) int { return a.at.Compare(b.at) })
	var lines []string
	for _, n := range r.notes {
		line := fmt.Sprintf("%6d  %s", n.at.Sub(r.began).Milliseconds(), n.text)
		if n.again > 0 {
			line += fmt.Sprintf(" (and %d times more until %d)", n.again, n.latest.Sub(r.began).Milliseconds())
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n")
}

// short returns a name for a session, and the end of any other id.
func (r *round) short(id string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if name := r.names[id]; name != "" {
		return name
	}
	return id[max(0, len(id)-6):]
}

func (r *round) noError(err error, what string) {
	if err != nil {
		r.t.Errorf("%s: %v", what, err)
	}
}

func (r *round) wrong(what string) {
	if what != "" {
		r.note("wrong: %s", what)
		r.t.Error(what)
	}
}

func (r *round) begin(o *operation) {
	r.mu.Lock()
	r.operations = append(r.operations, o)
	o.from, o.to = r.moment(), never
	o.hopeless = r.removed[o.session]
	r.mu.Unlock()
	where := ""
	if o.session != "" {
		where = " in " + r.short(o.session)
	}
	r.note("%s%s", o, where)
}

// moment returns a number that is higher each time. So of two operations it is known
// whether one of them had ended before the other one began. r must be locked.
func (r *round) moment() int {
	r.moments++
	return r.moments
}

func (r *round) operated(change func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	change()
}

func (r *round) finished(o *operation) {
	about := ""
	r.mu.Lock()
	o.to = r.moment()
	switch {
	case o.kind == doCreate && o.succeeded():
		id := idOf(o.answer)
		r.names[id] = fmt.Sprint("s", len(r.names)+1)
		about = " " + r.names[id]
	case o.kind == doDelete && (o.succeeded() || o.code == protocol.ErrorCodeSessionNotFound):
		r.removed[o.session] = true
	}
	r.mu.Unlock()
	if o.command != "" {
		about = " command " + r.short(o.command)
	}
	r.note("  #%d: %d %s%s, %d times without an answer, %d failed", o.number, o.status, o.code, about, o.unanswered, o.failed)
	if o.unanswered > 0 {
		r.happened(requestNoAnswer)
	}
	if o.open() {
		r.happened(requestUnknown)
	}
	switch o.code {
	case protocol.ErrorCodeTurnInProgress, protocol.ErrorCodeApprovalNotPending, protocol.ErrorCodeNoTurnInProgress:
		r.happened(refusedFaster)
	case protocol.ErrorCodeMachineOffline:
		r.happened(refusedOffline)
	}
}
