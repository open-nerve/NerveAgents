package testutil

import (
	"encoding/json"
	"maps"
	"slices"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// simDisk is what a SimEdge still has after a restart.
type simDisk struct {
	spools   map[string]*simSpool   // by session
	commands map[string]*simCommand // until the server has confirmed the result
	marks    map[string]*simMark    // of the running turns, by session
}

// simSpool holds the records of a session that the server has not confirmed.
type simSpool struct {
	next    int // the number of the next record
	records []protocol.DurableRecord
}

type simCommand struct {
	turnID string                  // of a prompt
	result *protocol.CommandResult // or nil, while it is being carried out
}

type simMark struct {
	turnID, nativeSessionID string
	tracked, ended          bool
	approvals               []string // that wait for an answer
	said                    []*simMessage
}

// simMessage is a message that the agent remembers. After a restart, the edge program
// stores those that it has not noted.
type simMessage struct {
	nativeID, text string
	noted          bool
}

func newSimDisk() *simDisk {
	return &simDisk{spools: map[string]*simSpool{}, commands: map[string]*simCommand{}, marks: map[string]*simMark{}}
}

func (d *simDisk) spool(sessionID string) *simSpool {
	if d.spools[sessionID] == nil {
		d.spools[sessionID] = &simSpool{next: 1}
	}
	return d.spools[sessionID]
}

func (d *simDisk) markOf(turnID string) *simMark {
	for _, mark := range d.marks {
		if turnID != "" && mark.turnID == turnID {
			return mark
		}
	}
	return nil
}

// record stores a record in the spool, and sends it if there is a connection.
func (p *simProgram) record(sessionID, turnID, kind, nativeID string, body any) {
	p.recordEvent(sessionID, turnID, kind, nativeID, "", body)
}

// Only a tracked turn gives each record an identity. The result of a
// successful approval uses the command's own id as proof of delivery.
func (p *simProgram) recordEvent(sessionID, turnID, kind, nativeID, eventID string, body any) {
	spool := p.e.disk.spool(sessionID)
	r := protocol.DurableRecord{
		Seq: spool.next, TurnID: turnID, At: protocol.FormatTime(time.Now()), Kind: kind, Body: p.encode(body),
	}
	if mark := p.e.disk.marks[sessionID]; mark != nil && mark.tracked {
		if eventID == "" {
			eventID = ids.New()
		}
		r.EventID = &eventID
	}
	if nativeID != "" {
		r.NativeID = &nativeID
	}
	spool.next++
	spool.records = append(spool.records, r)
	p.e.journal.Records[sessionID] = append(p.e.journal.Records[sessionID], r)
	p.written()
	p.send(&protocol.Records{Type: protocol.RecordsTypeRecords, SessionID: sessionID, Records: []protocol.DurableRecord{r}})
}

func (p *simProgram) recordsConfirmed(m *protocol.RecordsAck) {
	spool := p.e.disk.spools[m.SessionID]
	if spool == nil {
		return // the session is gone
	}
	if m.AckedSeq >= spool.next {
		p.e.t.Errorf("the server has confirmed the record %d of a session that has only %d", m.AckedSeq, spool.next-1)
	}
	spool.records = slices.DeleteFunc(spool.records, func(r protocol.DurableRecord) bool { return r.Seq <= m.AckedSeq })
	p.written()
}

// A tracked turn remembers durable writes on recovery. Legacy recovery
// can write the same resolution, message or end under another sequence.
func (p *simProgram) resolve(sessionID string, mark *simMark, approvalID, commandID string, body protocol.ApprovalResolvedBody) {
	body.ApprovalID = approvalID
	if !mark.tracked {
		p.record(sessionID, mark.turnID, "approval_resolved", "", body)
	}
	mark.approvals = slices.DeleteFunc(mark.approvals, func(id string) bool { return id == approvalID })
	if mark.tracked {
		p.recordEvent(sessionID, mark.turnID, "approval_resolved", "", commandID, body)
	}
	p.written()
}

func (p *simProgram) endTurn(sessionID string, mark *simMark, body protocol.TurnEndBody) {
	if !mark.ended {
		mark.ended = mark.tracked
		p.record(sessionID, mark.turnID, "turn_end", "", body)
	}
	delete(p.e.disk.marks, sessionID)
	p.written()
}

// begin notes that a command is being carried out. It returns false if the program has
// seen the command before; if there is a result already, the server gets it again.
func (p *simProgram) begin(id, turnID string) bool {
	if c := p.e.disk.commands[id]; c != nil {
		p.e.journal.Again = append(p.e.journal.Again, id)
		if c.result != nil {
			p.send(c.result)
		}
		return false
	}
	p.e.disk.commands[id] = &simCommand{turnID: turnID}
	p.written()
	return true
}

// finish stores and reports the result of a command.
func (p *simProgram) finish(id string, result any) {
	encoded := p.encode(result)
	p.settle(&protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: id, OK: true, Result: &encoded})
}

// refuse is finish for a command that has failed.
func (p *simProgram) refuse(id string, code protocol.ErrorCode, option ...protocol.OptionID) {
	detail := &protocol.ErrorDetail{Code: code, Message: "a secret of the simulated edge program"}
	if len(option) > 0 {
		detail.Option = &option[0]
	}
	p.settle(&protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: id, Error: detail})
}

func (p *simProgram) settle(result *protocol.CommandResult) {
	p.e.disk.commands[result.CommandID] = &simCommand{result: result}
	p.e.journal.Results[result.CommandID] = result
	p.written()
	p.send(result)
}

func (p *simProgram) resultConfirmed(id string) {
	if c := p.e.disk.commands[id]; c != nil && c.result != nil {
		delete(p.e.disk.commands, id)
		p.written()
	}
}

// forget removes everything that belongs to a session, which has been deleted.
func (p *simProgram) forget(sessionID string) {
	if s := p.sessions[sessionID]; s != nil {
		s.gone = true
		if s.turn != nil {
			s.turn.cancel()
		}
		delete(p.sessions, sessionID)
	}
	delete(p.e.disk.marks, sessionID)
	delete(p.e.disk.spools, sessionID)
	p.written()
}

func (p *simProgram) encode(v any) json.RawMessage {
	data, err := json.Marshal(v)
	if err != nil {
		p.e.t.Errorf("encode for the server: %T: %v", v, err)
	}
	return data
}

func sortedKeys[T any](m map[string]T) []string { return slices.Sorted(maps.Keys(m)) }

// SimJournal is all that a SimEdge has done since the test began. Nobody but the test
// has it: the program itself forgets.
type SimJournal struct {
	Records map[string][]protocol.DurableRecord // that were ever written, by session
	Done    []SimDone
	Results map[string]*protocol.CommandResult // the last one of each command
	Options map[string]SimOptions              // what was reported last, by session
	Again   []string                           // the commands that have come although it had seen them
	Running []string                           // those that it was still busy with when the server asked
}

// SimDone is a command that has taken effect. A command that was refused has none.
type SimDone struct {
	CommandID string
	Kind      protocol.CommandKind
	Params    json.RawMessage
}

func (j *SimJournal) add(c *protocol.Command) {
	j.Done = append(j.Done, SimDone{CommandID: c.CommandID, Kind: c.Kind, Params: c.Params})
}

// SimOptions are the options of a session as reported to the server.
type SimOptions struct {
	protocol.SessionOptions
	Uncertain bool // whether they have arrived: nothing repeats them, as the program was killed or the agent does not have the session
	stored    bool // in the result of a command, which is repeated
}

func (j *SimJournal) killed() {
	for id, o := range j.Options {
		o.Uncertain = !o.stored
		j.Options[id] = o
	}
}

func newSimJournal() SimJournal {
	return SimJournal{
		Records: map[string][]protocol.DurableRecord{}, Results: map[string]*protocol.CommandResult{},
		Options: map[string]SimOptions{},
	}
}

// Journal returns what the edge has done so far.
func (e *SimEdge) Journal() SimJournal {
	e.mu.Lock()
	defer e.mu.Unlock()
	j := SimJournal{
		Records: maps.Clone(e.journal.Records), Done: slices.Clone(e.journal.Done),
		Results: maps.Clone(e.journal.Results), Options: maps.Clone(e.journal.Options),
		Again: slices.Clone(e.journal.Again), Running: slices.Clone(e.journal.Running),
	}
	for id, records := range j.Records {
		j.Records[id] = slices.Clone(records)
	}
	return j
}

// SimState is what an edge program is busy with.
type SimState struct {
	Connected   bool
	Unconfirmed map[string]int    // records in the spool, by session
	Turns       map[string]string // running, by session
	Approvals   []string          // that wait for an answer
	Commands    int               // being carried out
	Results     int               // that are not confirmed
	Late        int               // options that can still change, although it has reported a failure
	Sessions    []string          // that it remembers
}

// AtRest reports whether the program is connected and has nothing to do and nothing to
// say.
func (s SimState) AtRest() bool {
	return s.Connected && len(s.Unconfirmed) == 0 && s.Commands == 0 && s.Results == 0 && s.Late == 0
}

// State returns what the edge is busy with now.
func (e *SimEdge) State() SimState {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.state()
}

func (e *SimEdge) state() SimState {
	s := SimState{
		Connected: e.program.line != nil && !e.program.killed, Late: e.program.late,
		Unconfirmed: map[string]int{}, Turns: map[string]string{},
	}
	s.Sessions = sortedKeys(e.disk.spools)
	for id, spool := range e.disk.spools {
		if len(spool.records) > 0 {
			s.Unconfirmed[id] = len(spool.records)
		}
	}
	for id, mark := range e.disk.marks {
		s.Turns[id] = mark.turnID
		s.Approvals = append(s.Approvals, mark.approvals...)
	}
	for _, c := range e.disk.commands {
		if c.result == nil {
			s.Commands++
		} else {
			s.Results++
		}
	}
	return s
}
