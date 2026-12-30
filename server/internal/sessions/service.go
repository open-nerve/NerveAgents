// Package sessions keeps the sessions. It turns what the machines report into their
// content and state: records into the timeline, the turns and the approvals, the
// outcomes of commands into what follows from them. And it carries out what the user
// does in them.
package sessions

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// Options are the limits of the sessions. Zero values stand for the defaults.
type Options struct {
	Timeout time.Duration // for each access to the database, 10 seconds
	// For deleting the data of a removed session, 10 minutes: with a long history it
	// takes long.
	DeleteTimeout time.Duration
	// Upper bounds for view 2. A single large item still gets its own page.
	HistoryRecords int // at most 200
	HistoryBytes   int // at most 8 MiB
}

// Service is the sessions.
type Service struct {
	details    *Details
	trackTools bool // Fixed before the service accepts requests.
	epoch      protocol.ToolIdentifier
	store      *store.Store
	commands   *commands.Service
	now        func() time.Time
	options    Options

	mu     sync.Mutex      // only for the map, never held for long
	closed map[string]bool // the projects that get no new sessions, see CloseProject
}

// New returns a Service, and has cmds tell it what becomes of the commands that
// concern sessions.
func New(st *store.Store, cmds *commands.Service, now func() time.Time, o Options) *Service {
	o.Timeout = cmp.Or(o.Timeout, 10*time.Second)
	o.DeleteTimeout = cmp.Or(o.DeleteTimeout, 10*time.Minute)
	s := &Service{epoch: protocol.ToolIdentifier(ids.New()), store: st, commands: cmds, now: now, options: o, closed: map[string]bool{}}
	s.followCommands()
	return s
}

// Get returns one session. If there is none with this id, the error is
// session_not_found.
func (s *Service) Get(ctx context.Context, id string) (protocol.Session, error) {
	if !ids.Valid(id) {
		return protocol.Session{}, apierr.SessionNotFound()
	}
	row, err := s.store.Read().GetSessionWithTurn(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.Session{}, apierr.SessionNotFound()
	}
	if err != nil {
		return protocol.Session{}, fmt.Errorf("read the session: %w", err)
	}
	return sessionWithTurnView(row)
}

// change is what one transaction does to a session, which is locked meanwhile. It
// gathers what the pages have to be told; publish does that at the end, so that
// each object is pushed once, in its final state.
type change struct {
	details *Details
	timelineChanges
	tx        *store.Tx
	sessionID string
	now       time.Time

	turns     map[string]*turn // those that were looked at, by their ids
	records   []int64          // the new ones
	approvals []int64          // the records of those whose state has changed
	session   bool             // whether something has changed that the pages see of the session itself

	shown *protocol.Session // the session as the pages are told, if they are
}

func (s *Service) change(tx *store.Tx, sessionID string) *change {
	return &change{details: s.details, timelineChanges: timelineChanges{epoch: s.epoch}, tx: tx, sessionID: sessionID, now: s.now(), turns: map[string]*turn{}}
}

// writeFunc changes a session. It gets the session as it was before.
type writeFunc = func(ctx context.Context, c *change, before dbgen.Session) error

// write runs fn in a transaction of the session, within the limit for the
// database, and publishes what fn has changed. If the machine has no such session,
// this is logged, and the error is store.ErrNotFound.
func (s *Service) write(ctx context.Context, machineID, sessionID string, fn writeFunc) error {
	if !ids.Valid(sessionID) {
		slog.Warn("a machine reports something about a session with an id that the server has not given out", "machine", machineID)
		return store.ErrNotFound
	}
	ctx, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	err := s.store.InSession(ctx, sessionID, func(tx *store.Tx, before dbgen.Session) error {
		found, err := tx.IsSessionOfMachine(ctx, dbgen.IsSessionOfMachineParams{ID: sessionID, MachineID: machineID})
		if err != nil {
			return fmt.Errorf("look for the machine of the session: %w", err)
		}
		if !found {
			return store.ErrNotFound
		}
		return s.run(ctx, tx, before, fn)
	})
	if errors.Is(err, store.ErrNotFound) { // usually it was deleted while the machine was offline
		slog.Info("a machine reports something about a session that it does not have", "machine", machineID, "session", sessionID)
	}
	return err
}

// writeForUser is write for a request of the user, for whom it does not matter
// which machine has the session. Once fn has begun, it goes on to the end, even if
// the browser is gone. The errors for the user, besides those of fn, are
// session_not_found, and machine_not_found and project_not_found if that is being
// removed, for which it does not wait.
func (s *Service) writeForUser(ctx context.Context, sessionID string, fn writeFunc) error {
	return s.writeUnlessGone(ctx, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		if s.isClosed(before.ProjectID) {
			return apierr.ProjectNotFound()
		}
		return fn(ctx, c, before)
	})
}

// writeUnlessGone is writeForUser without regard to the project. Removing the project
// removes its sessions.
func (s *Service) writeUnlessGone(ctx context.Context, sessionID string, fn writeFunc) error {
	err := store.ErrNotFound
	if ids.Valid(sessionID) {
		err = s.store.InSessionToEnd(ctx, s.options.Timeout, sessionID, func(ctx context.Context, tx *store.Tx, before dbgen.Session) error {
			return s.run(ctx, tx, before, fn)
		})
	}
	switch {
	case errors.Is(err, store.ErrMachineRemoved):
		return apierr.MachineNotFound()
	case errors.Is(err, store.ErrNotFound):
		return apierr.SessionNotFound()
	}
	return err
}

// run is what write and writeForUser have in common.
func (s *Service) run(ctx context.Context, tx *store.Tx, before dbgen.Session, fn writeFunc) error {
	c := s.change(tx, before.ID)
	if err := fn(ctx, c, before); err != nil {
		return err
	}
	return c.publish(ctx)
}

// publish reads what has changed as it is now, and has it pushed once the
// transaction is committed: the records first, then what follows from them.
func (c *change) publish(ctx context.Context) error {
	// RecordPush and ApprovalPush go to legacy subscribers only. The
	// queries apply the same projection as a page fetched over HTTP.
	if len(c.records) > 0 {
		rows, err := c.tx.ListTimelineRecords(ctx, c.records)
		if err != nil {
			return fmt.Errorf("read the new records: %w", err)
		}
		for _, row := range rows {
			record, err := timelineRecord(row)
			if err != nil {
				return err
			}
			c.tx.Publish(push.Event{SessionID: c.sessionID, Message: protocol.RecordPush{
				Type: protocol.RecordPushTypeRecord, SessionID: c.sessionID, Record: record,
			}})
		}
	}

	// A new record has the state of its approval with it.
	known := slices.DeleteFunc(slices.Clone(c.approvals), func(id int64) bool {
		_, isNew := slices.BinarySearch(c.records, id) // the ids ascend
		return isNew
	})
	if len(known) > 0 {
		rows, err := c.tx.ListApprovals(ctx, known)
		if err != nil {
			return fmt.Errorf("read the approvals: %w", err)
		}
		for _, row := range rows {
			c.tx.Publish(push.Event{SessionID: c.sessionID, Message: protocol.ApprovalPush{
				Type: protocol.ApprovalPushTypeApproval, SessionID: c.sessionID, RecordID: int(row.RecordID),
				State: approvalState(row.Status, row.OptionID),
			}})
		}
	}

	changed := []dbgen.Turn{}
	for _, t := range c.turns {
		if t.changed {
			changed = append(changed, t.Turn)
		}
	}
	slices.SortFunc(changed, func(a, b dbgen.Turn) int { return cmp.Compare(a.Number, b.Number) })
	for _, row := range changed {
		view, err := turnView(row)
		if err != nil {
			return err
		}
		c.tx.Publish(push.Event{Message: protocol.TurnPush{Type: protocol.TurnPushTypeTurn, SessionID: c.sessionID, Turn: view}})
	}

	if err := c.publishRevision(ctx); err != nil {
		return err
	}
	if !c.session {
		return nil
	}
	row, err := c.tx.GetSession(ctx, c.sessionID)
	if err != nil {
		return fmt.Errorf("read the session: %w", err)
	}
	active, err := c.activeTurn(ctx)
	if err != nil {
		return err
	}
	view, err := sessionView(row, active)
	if err != nil {
		return err
	}
	c.shown = &view
	c.tx.Publish(push.Event{Message: protocol.SessionPush{Type: protocol.SessionPushTypeSession, Session: view}})
	return nil
}

// activeTurn returns the turn of the session that is in progress, or nil.
func (c *change) activeTurn(ctx context.Context) (*dbgen.Turn, error) {
	row, err := c.tx.GetActiveTurn(ctx, c.sessionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read the turn in progress: %w", err)
	}
	return &row, nil
}
