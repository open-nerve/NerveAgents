package edgegw

import (
	"context"
	"slices"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// SetReaders replaces the capabilities of exactly the connection that sent
// this machine_status. Even on an immediate handover a new connection starts
// with none, independently of what the last machine status on disk says.
func (g *Gateway) SetReaders(ctx context.Context, machineID string, readers []protocol.ToolReaderCapability) {
	id, _ := ctx.Value(connectionKey{}).(string)
	g.mu.Lock()
	defer g.mu.Unlock()
	m := g.machines[machineID]
	if id == "" || m == nil || m.active == nil || m.active.id != id || m.active.ended() {
		return
	}
	m.active.readers = slices.Clone(readers)
	// Once a capability goes away, restoring it cannot revive the old read.
	for _, pending := range m.active.waiters {
		if !pending.readerCurrent() {
			pending.withdraw()
			if !pending.answered {
				pending.finish(detailReply{failure: "unsupported"})
			}
		}
	}
}

// Readers is for display. A detail request must check the same list again
// under the gateway lock when binding to a connection.
func (g *Gateway) Readers(machineID string) []protocol.ToolReaderCapability {
	g.mu.Lock()
	defer g.mu.Unlock()
	m := g.machines[machineID]
	if m == nil || !m.online || m.active == nil || m.active.ended() {
		return nil
	}
	return slices.Clone(m.active.readers)
}

// ActiveVersion reports only the accepted connection's version. Another
// authenticated hello may be rejected without replacing this connection.
func (g *Gateway) ActiveVersion(machineID string) (string, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	m := g.machines[machineID]
	if m == nil || !m.online || m.active == nil || m.active.ended() {
		return "", false
	}
	return m.active.edgeVersion, true
}
