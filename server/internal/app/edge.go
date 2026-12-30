package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/live"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/machines"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/stopping"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/webws"
)

// edge is the edgegw.Handler: it passes on what happens on the connections of the
// machines to the package that it concerns.
type edge struct {
	stop   context.Context // see package stopping
	limits limits

	gateway  *edgegw.Gateway
	machines *machines.Service
	commands *commands.Service
	sessions *sessions.Service
	pages    *webws.Hub
	live     *live.Relay
}

// limited returns the context for a callback, which can last for so long at most.
func (e *edge) limited(ctx context.Context, limit time.Duration) (context.Context, context.CancelFunc) {
	ctx, done := stopping.With(ctx, e.stop)
	ctx, cancel := context.WithTimeout(ctx, limit)
	return ctx, func() { cancel(); done() }
}

// Hello is machines.Hello.
func (e *edge) Hello(ctx context.Context, h *protocol.Hello) (*protocol.HelloRejected, error) {
	ctx, done := stopping.With(ctx, e.stop)
	defer done()
	return e.machines.Hello(ctx, h)
}

// Connected puts the server and the machine on the same footing again.
func (e *edge) Connected(ctx context.Context, machineID string) error {
	ctx, done := e.limited(ctx, e.limits.connected)
	defer done()
	// Whoever removes a machine closes its connections. That cannot have reached this
	// one if it happened after the hello was checked and before the gateway knew it.
	if err := e.machines.Seen(ctx, machineID); err != nil {
		return fmt.Errorf("look whether the machine is still there: %w", err)
	}
	if err := e.commands.Connected(ctx, machineID); err != nil {
		return err
	}
	e.pages.Rewatch(machineID)
	return nil
}

// Handle passes a message on. The gateway has sorted out what is not in the protocol,
// and every further hello.
func (e *edge) Handle(ctx context.Context, machineID string, m protocol.EdgeToCenter) error {
	ctx, done := stopping.With(ctx, e.stop)
	defer done()
	switch m := m.(type) {
	case *protocol.MachineStatus:
		return e.machines.UpdateStatus(ctx, machineID, m)
	case *protocol.Records:
		answer, err := e.sessions.Records(ctx, machineID, m)
		if errors.Is(err, sessions.ErrRecordConflict) {
			// The pause has no acknowledgement number. All pending data stays on the machine.
			id := m.SessionID
			if !ids.Valid(id) {
				id = "unknown"
			}
			slog.Warn("cannot verify a record, session sync is paused", "machine", machineID, "session", id)
			pause := &protocol.RecordsPaused{Type: "records_paused", SessionID: m.SessionID, Reason: "record_conflict"}
			if err := e.gateway.Reply(ctx, machineID, pause); err != nil && !errors.Is(err, edgegw.ErrOffline) {
				return fmt.Errorf("pause record delivery: %w", err)
			}
			return edgegw.ErrRecordsPaused
		}
		if err != nil {
			return err
		}
		// If the machine does not get it, it reports the records again.
		if err := e.gateway.Reply(ctx, machineID, answer); err != nil && !errors.Is(err, edgegw.ErrOffline) {
			return fmt.Errorf("answer to records: %w", err)
		}
		return nil
	case *protocol.ToolDetailResult:
		// Only the gateway can consume a detail result on its original connection.
		return nil
	case *protocol.SessionInfo:
		return e.sessions.Info(ctx, machineID, m)
	case *protocol.Live:
		if e.pages.LiveWanted(machineID, m.SessionID) {
			e.live.Publish(&protocol.LivePush{
				Type: protocol.LivePushTypeLive, SessionID: m.SessionID, TurnID: m.TurnID, Event: m.Event,
			})
		}
		return nil
	case *protocol.CommandResult:
		return e.commands.HandleResult(ctx, machineID, m)
	case *protocol.CommandsState:
		if err := e.commands.HandleState(ctx, machineID, m); err != nil {
			return err
		}
		// Not before that: one of the open commands may be to close a session.
		return e.sessions.ClearTombstones(ctx, machineID)
	default:
		return fmt.Errorf("nobody is responsible for a %T", m)
	}
}

// Disconnected is commands.Disconnected.
func (e *edge) Disconnected(machineID string) {
	ctx, done := e.limited(context.Background(), e.limits.callback)
	defer done()
	if err := e.commands.Disconnected(ctx, machineID); err != nil {
		e.logFault("cannot note that the results of the commands of a machine are unknown", machineID, err)
	}
}

// PresenceChanged is machines.Announce. It has no limit here: that would only count while
// it waits for the announcements before it, and if it were skipped then, the pages would
// go on showing the old state. Each has a limit of its own once it has begun, so the wait
// ends too.
func (e *edge) PresenceChanged(machineID string) {
	ctx, done := stopping.With(context.Background(), e.stop)
	defer done()
	if err := e.machines.Announce(ctx, machineID); err != nil {
		e.logFault("cannot tell the pages whether a machine is online", machineID, err)
	}
}

// Seen is machines.Seen.
func (e *edge) Seen(machineID string) {
	ctx, done := e.limited(context.Background(), e.limits.callback)
	defer done()
	err := e.machines.Seen(ctx, machineID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		slog.Info("a machine that is removed is still connected", "machine", machineID)
		e.gateway.Disconnect(machineID)
	case err != nil:
		e.logFault("cannot note that a machine was heard from", machineID, err)
	}
}

// logFault says what a callback could not do. If a request has needed all of the time
// that there is when the server stops, the callbacks of the machines are cut off with it.
// Nothing is missing then: the next start knows that the results are unknown, and there
// are no pages any more.
func (e *edge) logFault(what, machineID string, err error) {
	level := slog.LevelError
	if e.stop.Err() != nil && errors.Is(err, context.Canceled) {
		level = slog.LevelInfo
	}
	slog.Log(context.Background(), level, what, "machine", machineID, "error", logsafe.Error(err))
}
