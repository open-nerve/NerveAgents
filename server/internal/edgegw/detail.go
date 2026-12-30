package edgegw

import (
	"context"
	"errors"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const (
	readsPerMachine = 2
	detailQueue     = 4 // two reads and their cancellations, independent of commands
)

// Detail is one read on one connection. The caller must Close it even if it
// never waits, or cannot use the reply. No reply is forwarded to a Handler.
type Detail struct {
	ctx    context.Context
	conn   *conn
	read   protocol.ToolDetailRead
	reader protocol.ToolReaderCapability
	reply  chan detailReply // buffered once, written once, never closed

	// The gateway lock covers the waiter, its queue entry and its first answer.
	sent, answered bool
}

type detailReply struct {
	result  *protocol.ToolDetailResult
	failure protocol.ToolReadFailure
}

// A cancellation only holds its routing key. It must never outlive its connection.
type detailWrite struct {
	task   *Detail
	cancel *protocol.ToolDetailCancel
}

func interrupted(ctx context.Context) protocol.ToolReadFailure {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return "timeout"
	}
	return "cancelled"
}

// BeginDetail binds the read to the active connection with the requested
// capability. A full queue cannot displace reliable traffic or close a socket.
func (g *Gateway) BeginDetail(ctx context.Context, read protocol.ToolDetailRead) (*Detail, protocol.ToolReadFailure) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if ctx.Err() != nil {
		return nil, interrupted(ctx)
	}
	m := g.machines[string(read.MachineID)]
	if g.stopping || m == nil || !m.online || m.active == nil || m.active.ended() {
		return nil, "offline"
	}
	c := m.active
	reader, ok := c.readerFor(read)
	if !ok {
		return nil, "unsupported"
	}
	if len(c.waiters) >= readsPerMachine || c.waiters[read.RequestID] != nil {
		return nil, "busy"
	}
	task := &Detail{ctx: ctx, conn: c, read: read, reader: reader, reply: make(chan detailReply, 1)}
	select {
	case c.details <- detailWrite{task: task}:
		c.waiters[read.RequestID] = task
		return task, ""
	default:
		return nil, "busy"
	}
}

// Only capabilities of this connection count. Guarded by Gateway.mu.
func (c *conn) readerFor(read protocol.ToolDetailRead) (protocol.ToolReaderCapability, bool) {
	ref := read.Ref
	if ref.ItemType == nil {
		return protocol.ToolReaderCapability{}, false
	}
	for _, capability := range c.readers {
		if capability.ItemType != *ref.ItemType || string(capability.Driver) != string(ref.Driver) || int(capability.Format) != int(ref.Format) {
			continue
		}
		phase := capability.History
		if read.Phase == "runtime" {
			phase = capability.Runtime
		}
		return capability, phase != "" && phase != "unsupported" && phase != "unknown"
	}
	return protocol.ToolReaderCapability{}, false
}

// Do not silently switch to another driver version while a read is active.
func (task *Detail) readerCurrent() bool {
	reader, ok := task.conn.readerFor(task.read)
	return ok && reader == task.reader
}

func (w detailWrite) frame(c *conn) []byte {
	if w.cancel != nil {
		frame, _ := protocol.EncodeCenterToEdge(w.cancel)
		return frame
	}
	task := w.task
	read := task.read
	read.RemainingMs = 8000
	if deadline, ok := task.ctx.Deadline(); ok {
		read.RemainingMs = min(8000, int(time.Until(deadline).Milliseconds()))
	}
	// Encoding and validation do not hold up the other machines.
	data, err := protocol.EncodeCenterToEdge(&read)
	c.gateway.mu.Lock()
	defer c.gateway.mu.Unlock()
	if task.ctx.Err() != nil || c.waiters[read.RequestID] != task || c.ended() || task.answered {
		return nil
	}
	switch {
	case read.RemainingMs <= 0:
		task.finish(detailReply{failure: "timeout"})
	case err != nil || len(data) > maxMessage:
		task.finish(detailReply{failure: "unavailable"})
	case !task.readerCurrent():
		task.finish(detailReply{failure: "unsupported"})
	default:
		task.sent = true
		return data
	}
	return nil
}

func (task *Detail) finish(reply detailReply) {
	task.answered = true
	task.reply <- reply
}

func (c *conn) detailResult(m *protocol.ToolDetailResult) {
	c.gateway.mu.Lock()
	defer c.gateway.mu.Unlock()
	task := c.waiters[m.RequestID]
	if task == nil || c.ended() || task.ctx.Err() != nil || !task.sent || task.answered || !task.read.Matches(m) {
		return
	}
	// The edge may learn that a running call ended before its update reaches
	// us. A native history reply still requires a confirmed reference and
	// the corresponding capability on this exact connection.
	if m.Detail != nil && m.Detail.Source == "history" && task.read.Phase == "runtime" {
		if task.read.Ref.State != "confirmed" {
			task.finish(detailReply{failure: "ambiguous"})
			return
		}
		history := task.read
		history.Phase = "history"
		if reader, ok := c.readerFor(history); !ok || reader != task.reader {
			task.finish(detailReply{failure: "unsupported"})
			return
		}
	}
	task.finish(detailReply{result: m})
}

// Wait returns once, on the first matching answer or interruption. It does
// not keep a machine or the gateway locked while the caller is waiting.
func (task *Detail) Wait() (*protocol.ToolDetailResult, protocol.ToolReadFailure) {
	select {
	case <-task.ctx.Done():
		return nil, interrupted(task.ctx)
	case <-task.conn.ctx.Done():
		return nil, "offline"
	case response := <-task.reply:
		return response.result, response.failure
	}
}

// Current is the last check before sending the answer to the requesting page.
func (task *Detail) Current() bool {
	c := task.conn
	c.gateway.mu.Lock()
	defer c.gateway.mu.Unlock()
	return task.ctx.Err() == nil && !c.ended() && c.machine.active == c && c.waiters[task.read.RequestID] == task && task.readerCurrent()
}

// Close withdraws an unsent read or asks the original connection to cancel it.
// The short read deadline on the edge is the backstop if the queue is full.
func (task *Detail) Close() {
	g := task.conn.gateway
	g.mu.Lock()
	defer g.mu.Unlock()
	task.withdraw()
}

// withdraw requires the gateway lock and is safe to repeat.
func (task *Detail) withdraw() {
	c, read := task.conn, task.read
	if c.waiters[read.RequestID] != task {
		return
	}
	delete(c.waiters, read.RequestID)
	if !task.sent || task.answered || c.ended() {
		return
	}
	cancel := &protocol.ToolDetailCancel{
		Type: "tool_detail_cancel", RequestID: read.RequestID, SessionID: read.SessionID,
		TurnID: read.TurnID, CallKey: read.CallKey, BindingVersion: read.BindingVersion,
	}
	select {
	case c.details <- detailWrite{cancel: cancel}:
	default:
	}
}
