// Package machines keeps the machines that the server controls: what they are
// called, what they have reported about themselves, and whether they may
// connect. A machine proves who it is with its credential, of which only the
// hash is stored.
package machines

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// unnamed is what a machine is called whose host name has nothing that could be
// shown.
const unnamed = "machine"

// Service is the machines.
type Service struct {
	store     *store.Store
	online    func(machineID string) bool
	now       func() time.Time
	onRemoved []func(machineID string)

	announcing sync.Mutex    // see Announce; never wait for it while holding a connection
	timeout    time.Duration // how long removing and announcing may take
}

// New returns a Service. online says whether a machine is connected right now;
// it must not call the Service.
func New(st *store.Store, online func(machineID string) bool, now func() time.Time) *Service {
	return &Service{store: st, online: online, now: now, timeout: 10 * time.Second}
}

// Add stores a new machine as part of tx and returns its id and its credential,
// which is nowhere else and must only be given out once tx is committed. The
// machine is announced then. os is what the machine says about itself.
func (s *Service) Add(ctx context.Context, tx *store.Tx, os protocol.MachineOS) (id, credential string, err error) {
	os = fitted(os)
	system, err := json.Marshal(os)
	if err != nil {
		return "", "", fmt.Errorf("encode the system of the machine: %w", err)
	}
	id = ids.New()
	credential, hash := ids.Secret()
	err = tx.CreateMachine(ctx, dbgen.CreateMachineParams{
		ID: id, Name: os.Hostname, CredentialHash: hash, OS: system, CreatedAt: s.now(),
	})
	if err != nil {
		return "", "", fmt.Errorf("store the machine: %w", err)
	}
	tx.AfterCommit(func() { s.announce(ctx, id) })
	return id, credential, nil
}

// fitted makes the host name fit to be a name, which it becomes.
func fitted(os protocol.MachineOS) protocol.MachineOS {
	os.Hostname = cmp.Or(names.Fit(os.Hostname), unnamed)
	return os
}

// List returns all machines, the oldest first.
func (s *Service) List(ctx context.Context) (protocol.MachineList, error) {
	rows, err := s.store.Read().ListMachines(ctx)
	if err != nil {
		return protocol.MachineList{}, fmt.Errorf("list the machines: %w", err)
	}
	list := protocol.MachineList{Items: make([]protocol.Machine, 0, len(rows))}
	for _, row := range rows {
		machine, err := s.view(row)
		if err != nil {
			return protocol.MachineList{}, err
		}
		list.Items = append(list.Items, machine)
	}
	return list, nil
}

// Get returns one machine; if there is none with this id, the error has the
// code machine_not_found.
func (s *Service) Get(ctx context.Context, id string) (protocol.Machine, error) {
	if !ids.Valid(id) {
		return protocol.Machine{}, notFound()
	}
	row, err := s.store.Read().GetMachine(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.Machine{}, notFound()
	}
	if err != nil {
		return protocol.Machine{}, fmt.Errorf("read the machine: %w", err)
	}
	return s.view(row)
}

// Rename gives the machine another name, by the rule of names.Check.
func (s *Service) Rename(ctx context.Context, id, name string) (protocol.Machine, error) {
	name, err := names.Check(name)
	if err != nil {
		return protocol.Machine{}, err
	}
	if !ids.Valid(id) {
		return protocol.Machine{}, notFound()
	}
	var row dbgen.Machine
	err = s.store.Tx(ctx, func(tx *store.Tx) error {
		row, err = tx.RenameMachine(ctx, dbgen.RenameMachineParams{ID: id, Name: name})
		if errors.Is(err, pgx.ErrNoRows) {
			return notFound()
		}
		if err != nil {
			return fmt.Errorf("rename the machine: %w", err)
		}
		return nil
	})
	if err != nil {
		return protocol.Machine{}, err
	}
	s.announce(ctx, id)
	return s.view(row)
}

// Remove deletes the machine with all that the server has of it, which ends its
// credential. Nothing on the machine itself is touched. Once it has begun, it
// does not stop when the client goes away, see store.TxToEnd.
func (s *Service) Remove(ctx context.Context, id string) error {
	if !ids.Valid(id) {
		return notFound()
	}
	found := false
	err := s.store.TxToEnd(ctx, s.timeout, func(ctx context.Context, tx *store.Tx) error {
		n, err := tx.DeleteMachine(ctx, id)
		if err != nil {
			return fmt.Errorf("delete the machine: %w", err)
		}
		if n == 0 {
			return notFound()
		}
		found = true
		tx.AfterCommit(func() {
			// Behind any announcement that has read the machine before it was
			// gone, so that no page gets it back.
			s.announcing.Lock()
			defer s.announcing.Unlock()
			s.store.Publish(push.Event{Message: protocol.MachineRemovedPush{
				Type: protocol.MachineRemovedPushTypeMachineRemoved, MachineID: id,
			}})
		})
		return nil
	})
	// Also if the commit failed, as its outcome is unknown then: a machine that
	// is still there just connects again.
	if found {
		for _, fn := range s.onRemoved {
			fn(id)
		}
	}
	return err
}

// OnRemoved has fn called with the id of each machine that has been removed, so
// that its connection can be closed. It is not safe to call OnRemoved once
// requests are being served.
func (s *Service) OnRemoved(fn func(machineID string)) {
	s.onRemoved = append(s.onRemoved, fn)
}

// Announce pushes the machine as it is now to all pages; a machine that is gone
// is not announced. Every push of a machine goes through here: one mutex is held
// from reading to publishing, so that the last event is the newest state. It has
// to be called after whatever changes the machine or what online answers, and
// not inside a transaction. That ctx is cancelled does not stop it, as the
// change that it reports has happened.
func (s *Service) Announce(ctx context.Context, machineID string) error {
	if !ids.Valid(machineID) {
		return nil
	}
	s.announcing.Lock()
	defer s.announcing.Unlock()
	// The time counts from here, not while waiting for others.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.timeout)
	defer cancel()
	row, err := s.store.Read().GetMachine(ctx, machineID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read the machine: %w", err)
	}
	machine, err := s.view(row)
	if err != nil {
		return err
	}
	s.store.Publish(push.Event{Message: protocol.MachinePush{Type: protocol.MachinePushTypeMachine, Machine: machine}})
	return nil
}

// announce is Announce for changes that are done, and succeed whether or not
// the pages learn of them.
func (s *Service) announce(ctx context.Context, machineID string) {
	if err := s.Announce(ctx, machineID); err != nil {
		slog.Error("cannot tell the pages about a machine", "machine", machineID, "error", logsafe.Error(err))
	}
}

func notFound() error {
	return apierr.New(protocol.ErrorCodeMachineNotFound, "machine not found")
}

// view is the machine as the pages see it.
func (s *Service) view(row dbgen.Machine) (protocol.Machine, error) {
	machine := protocol.Machine{
		ID: row.ID, Name: row.Name, EdgeVersion: row.EdgeVersion, Status: protocol.MachineStateOffline,
		Agents: []protocol.AgentStatus{},
	}
	switch {
	case s.online(row.ID):
		machine.Status = protocol.MachineStateOnline
	// Against the version of this server, so that after an upgrade of the server
	// it shows before the machine has connected again.
	case row.ProtocolVersion != nil && *row.ProtocolVersion != protocol.Version:
		machine.Status = protocol.MachineStateNeedsUpgrade
	}
	if row.LastSeenAt != nil {
		seen := protocol.FormatTime(*row.LastSeenAt)
		machine.LastSeenAt = &seen
	}
	if row.OS != nil {
		if err := json.Unmarshal(*row.OS, &machine.OS); err != nil {
			return protocol.Machine{}, fmt.Errorf("decode the system of the machine: %w", err)
		}
	}
	if err := json.Unmarshal(row.Agents, &machine.Agents); err != nil {
		return protocol.Machine{}, fmt.Errorf("decode the agents of the machine: %w", err)
	}
	return machine, nil
}
