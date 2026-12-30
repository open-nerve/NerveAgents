package testutil

import (
	"context"
	"io"
	"time"

	"github.com/coder/websocket"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// batch is how many records at most a SimEdge sends in one message when it connects.
const batch = 20

// simLine is a connection that the server has accepted.
type simLine struct {
	queue   []protocol.EdgeToCenter
	more    chan struct{}                  // has an element when the queue has grown
	watched map[string]bool                // the sessions that a page looks at
	records map[string]int                 // the last number that was sent, by session
	results map[string]bool                // that were sent, by command
	batches map[string][]*protocol.Records // only while observing acknowledgements
}

// connect returns when the connection has ended, and whether the server had accepted
// it.
func (p *simProgram) connect() (accepted bool) {
	url := p.e.o.URL()
	if url == "" {
		return false
	}
	ctx, cancel := context.WithCancel(p.ctx)
	defer cancel()
	dialing, dialed := context.WithTimeout(ctx, 20*time.Second)
	conn, _, err := websocket.Dial(dialing, url, &websocket.DialOptions{HTTPClient: p.e.o.HTTP}) //nolint:bodyclose // the library has read it
	dialed()
	if err != nil {
		return false
	}
	defer func() { _ = conn.CloseNow() }()
	conn.SetReadLimit(maxEdgeMessage)

	l := &simLine{more: make(chan struct{}, 1), watched: map[string]bool{}, records: map[string]int{}, results: map[string]bool{}}
	if p.e.o.ObserveAck != nil {
		l.batches = map[string][]*protocol.Records{}
	}
	half := false
	defer func() { p.hangUp(l, half) }() // also if the program is killed
	p.goroutines.Go(func() {
		defer cancel()
		p.write(ctx, conn, l)
	})
	p.do(func() {
		l.send(&protocol.Hello{
			Type: protocol.HelloTypeHello, ProtocolVersion: protocol.Version, EdgeVersion: "test",
			MachineID: p.e.o.MachineID, Credential: p.e.o.Credential,
		})
	})
	for {
		_, r, err := conn.Reader(ctx)
		if err != nil {
			return accepted
		}
		data, err := io.ReadAll(r)
		if err != nil {
			half = true
			return accepted
		}
		m, err := protocol.DecodeCenterToEdge(data)
		if err != nil {
			p.e.t.Errorf("the server sent an edge program a message that is not in the protocol: %v", err)
			return accepted
		}
		if ack, ok := m.(*protocol.RecordsAck); ok && p.e.o.ObserveAck != nil {
			var batch *protocol.Records
			p.do(func() {
				if q := l.batches[ack.SessionID]; len(q) > 0 {
					batch, l.batches[ack.SessionID] = q[0], q[1:]
				}
			})
			if batch == nil {
				p.e.t.Error("a confirmation arrived without a batch on this connection")
			} else {
				p.e.o.ObserveAck(batch, ack)
			}
		}
		switch p.e.o.Receive(m) {
		case Lost:
			return accepted
		case Repeated:
			p.handle(l, m)
		}
		p.handle(l, m)
		p.do(func() { accepted = p.line == l })
	}
}

func (p *simProgram) handle(l *simLine, m protocol.CenterToEdge) {
	switch m := m.(type) {
	case *protocol.HelloOK:
		p.do(func() { p.introduce(l) })
	case *protocol.HelloRejected:
		p.e.t.Errorf("the server refuses the machine: %s", m.Reason)
	case *protocol.CommandsPending:
		p.do(func() { p.reconcile(m.CommandIDs) })
	case *protocol.Command:
		p.command(m)
	case *protocol.CommandResultAck:
		p.do(func() { p.resultConfirmed(m.CommandID) })
	case *protocol.RecordsAck:
		p.do(func() { p.recordsConfirmed(m) })
	case *protocol.SessionGone:
		p.do(func() { p.forget(m.SessionID) })
	case *protocol.Watch:
		p.do(func() { p.watch(l, m) })
	}
}

// introduce sends what the server has to know before anything else, and all records
// that it has not confirmed. Those that come after that are in their order.
func (p *simProgram) introduce(l *simLine) {
	p.line = l
	version := "1.0.0"
	signedIn := true
	p.send(&protocol.MachineStatus{
		Type: protocol.MachineStatusTypeMachineStatus,
		OS:   protocol.MachineOS{Platform: "linux", Arch: "x64", Hostname: "a secret host"},
		Agents: []protocol.AgentStatus{
			{Kind: protocol.AgentKindCodex, Installed: true, Version: &version, SignedIn: &signedIn},
		},
	})
	for _, id := range sortedKeys(p.e.disk.spools) {
		for left := p.e.disk.spools[id].records; len(left) > 0; left = left[min(batch, len(left)):] {
			records := append([]protocol.DurableRecord{}, left[:min(batch, len(left))]...)
			p.send(&protocol.Records{Type: protocol.RecordsTypeRecords, SessionID: id, Records: records})
		}
	}
}

// reconcile tells the server what has become of the commands that it asks about, then
// all other results that it has not confirmed. The options come last: those in a result
// can be older.
func (p *simProgram) reconcile(asked []string) {
	state := &protocol.CommandsState{
		Type: protocol.CommandsStateTypeCommandsState,
		Seen: []protocol.SeenCommand{}, Running: []string{}, Unseen: []string{},
	}
	answered := map[string]bool{}
	for _, id := range asked {
		answered[id] = true
		switch c := p.e.disk.commands[id]; {
		case c == nil:
			state.Unseen = append(state.Unseen, id)
		case c.result == nil:
			state.Running = append(state.Running, id)
			p.e.journal.Running = append(p.e.journal.Running, id)
		default:
			state.Seen = append(state.Seen, protocol.SeenCommand{CommandID: id, OK: c.result.OK, Result: c.result.Result, Error: c.result.Error})
		}
	}
	p.send(state)
	for _, id := range sortedKeys(p.e.disk.commands) {
		if c := p.e.disk.commands[id]; c.result != nil && !answered[id] {
			p.send(c.result)
		}
	}
	for _, id := range sortedKeys(p.sessions) {
		if s := p.sessions[id]; s.options != nil && (s.open || s.unsent) {
			p.sendInfo(s)
		}
	}
}

// send puts a message in the queue of the connection, if there is one.
func (p *simProgram) send(m protocol.EdgeToCenter) {
	if p.line != nil {
		p.line.send(m)
	}
}

func (l *simLine) send(m protocol.EdgeToCenter) {
	l.queue = append(l.queue, m)
	select {
	case l.more <- struct{}{}:
	default:
	}
}

func (p *simProgram) write(ctx context.Context, conn *websocket.Conn, l *simLine) {
	for {
		select {
		case <-l.more:
		case <-ctx.Done():
			return
		}
		var queue []protocol.EdgeToCenter
		p.do(func() { queue, l.queue = l.queue, nil })
		for _, m := range queue {
			data, err := protocol.EncodeEdgeToCenter(m)
			if err != nil {
				p.e.t.Errorf("a simulated edge program made a message that is not in the protocol: %T: %v", m, err)
				continue
			}
			p.do(func() { l.sending(m) })
			if conn.Write(ctx, websocket.MessageText, data) != nil {
				return
			}
		}
	}
}

func (l *simLine) sending(m protocol.EdgeToCenter) {
	switch m := m.(type) {
	case *protocol.Records:
		l.records[m.SessionID] = m.Records[len(m.Records)-1].Seq
		if l.batches != nil {
			l.batches[m.SessionID] = append(l.batches[m.SessionID], m)
		}
	case *protocol.CommandResult:
		l.results[m.CommandID] = true
	case *protocol.CommandsState:
		for _, c := range m.Seen {
			l.results[c.CommandID] = true
		}
	}
}

// hangUp notes that the connection has ended. The program may be dead by now.
func (p *simProgram) hangUp(l *simLine, half bool) {
	p.e.mu.Lock()
	defer p.e.mu.Unlock()
	if p.line == l {
		p.tell(l, half)
		p.line = nil
	}
}

// tell reports what the end of the connection or of the program has interrupted. l is
// the connection, if there was one.
func (p *simProgram) tell(l *simLine, half bool) {
	if stopped := !p.killed && p.ctx.Err() != nil; stopped || l == nil && (!p.killed || p.told) {
		return
	}
	p.told = p.killed
	i := p.interrupted(l)
	i.Half = half
	p.e.o.Interrupted(i)
}

func (p *simProgram) interrupted(l *simLine) SimInterrupted {
	i := SimInterrupted{Killed: p.killed}
	for id, spool := range p.e.disk.spools {
		for _, r := range spool.records {
			if l != nil && r.Seq <= l.records[id] {
				i.Records++
			}
		}
	}
	for id, c := range p.e.disk.commands {
		if c.result == nil {
			i.Commands++
		} else if l != nil && l.results[id] {
			i.Results++
		}
	}
	for _, mark := range p.e.disk.marks {
		i.Turns++
		i.Approvals += len(mark.approvals)
	}
	return i
}
