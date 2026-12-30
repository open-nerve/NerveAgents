// Package machines keeps the machines that the server controls: what they are
// called, what they have reported about themselves, and whether they may
// connect. A machine proves who it is with its credential, of which only the
// hash is stored.
package machines

import (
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
	"github.com/open-nerve/nerveagents/server/internal/runs"
	"github.com/open-nerve/nerveagents/server/internal/stopping"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// ReaderRegistry belongs to the current gateway. SetReaders has to
// verify the identity of the connection in ctx.
type ReaderRegistry interface {
	SetReaders(ctx context.Context, machineID string, readers []protocol.ToolReaderCapability)
	Readers(machineID string) []protocol.ToolReaderCapability
	ActiveVersion(machineID string) (string, bool)
}

// UseReaders binds the gateway before the service begins accepting requests.
func (s *Service) UseReaders(r ReaderRegistry) { s.readers = r }

// Service is the machines.
type Service struct {
	store     *store.Store
	readers   ReaderRegistry
	online    func(machineID string) bool
	now       func() time.Time
	onRemoved []func(machineID string)

	announcing sync.Mutex // see Announce; never wait for it while holding a connection

	removals runs.Group // by the ids of the machines

	timeout time.Duration // how long a change and an announcement may take
	// Deleting a long history takes long: millions of records, minutes.
	deleteTimeout time.Duration
}

// New returns a Service. online says whether a machine is connected right now;
// it must not call the Service.
func New(st *store.Store, online func(machineID string) bool, now func() time.Time) *Service {
	return &Service{
		store: st, online: online, now: now,
		timeout: 10 * time.Second, deleteTimeout: 10 * time.Minute,
	}
}

// Add stores a new machine as part of tx and returns its id and its credential,
// which is nowhere else and must only be given out once tx is committed. The
// machine is announced then. os is what the machine says about itself.
func (s *Service) Add(ctx context.Context, tx *store.Tx, os protocol.MachineOS) (id, credential string, err error) {
	os = reportedOS(os)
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
	tx.AfterCommit(func() {
		slog.Info("a machine has been added", "machine", id)
		s.announce(ctx, id)
	})
	return id, credential, nil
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
		return protocol.Machine{}, apierr.MachineNotFound()
	}
	row, err := s.store.Read().GetMachine(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.Machine{}, apierr.MachineNotFound()
	}
	if err != nil {
		return protocol.Machine{}, fmt.Errorf("read the machine: %w", err)
	}
	return s.view(row)
}

// Rename gives the machine another name, by the rule of names.Check, and returns
// the machine as it is announced then. A machine that is being removed is not
// found.
func (s *Service) Rename(ctx context.Context, id, name string) (protocol.Machine, error) {
	name, err := names.Check(name)
	if err != nil {
		return protocol.Machine{}, err
	}
	if !ids.Valid(id) {
		return protocol.Machine{}, apierr.MachineNotFound()
	}
	var row dbgen.Machine
	err = s.store.TxToEnd(ctx, s.timeout, func(ctx context.Context, tx *store.Tx) error {
		row, err = tx.RenameMachine(ctx, dbgen.RenameMachineParams{ID: id, Name: name})
		if errors.Is(err, pgx.ErrNoRows) {
			return apierr.MachineNotFound()
		}
		if err != nil {
			return fmt.Errorf("rename the machine: %w", err)
		}
		tx.AfterCommit(func() { slog.Info("a machine has been renamed", "machine", id) })
		return nil
	})
	if err != nil {
		return protocol.Machine{}, err
	}
	// Read again, as the answer must not be older than what the pages are told.
	current, err := s.publishCurrent(ctx, id, false)
	switch {
	case err != nil:
		logNotAnnounced(id, err)
		return s.view(row) // renamed all the same
	case current == nil:
		return protocol.Machine{}, apierr.MachineNotFound() // removed in the meantime
	}
	return *current, nil
}

// Announce pushes the machine as it is now to all pages; a machine that is gone
// is not announced. Every push of a machine goes through the same mutex, held
// from reading to publishing, so that the last event is the newest state. It has
// to be called after whatever changes the machine or what online answers, and
// not inside a transaction. That ctx is cancelled does not stop it, as the
// change that it reports has happened.
func (s *Service) Announce(ctx context.Context, machineID string) error {
	if !ids.Valid(machineID) {
		return nil
	}
	_, err := s.publishCurrent(ctx, machineID, false)
	return err
}

// publishCurrent is Announce, and returns what it has published, or nil if the
// machine is gone. The pages are told that it is gone only with orRemoval.
func (s *Service) publishCurrent(ctx context.Context, id string, orRemoval bool) (*protocol.Machine, error) {
	s.announcing.Lock()
	defer s.announcing.Unlock()
	// The time counts from here, not while waiting for others.
	ctx, cancel := context.WithTimeout(stopping.Detach(ctx), s.timeout)
	defer cancel()
	row, err := s.store.Read().GetMachine(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		if orRemoval {
			s.publishRemoval(id)
		}
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read the machine: %w", err)
	}
	machine, err := s.view(row)
	if err != nil {
		return nil, err
	}
	s.store.Publish(push.Event{Message: protocol.MachinePush{Type: protocol.MachinePushTypeMachine, Machine: s.withReaders(machine)}})
	return &machine, nil
}

// announce is Announce for changes that are done, and succeed whether or not
// the pages learn of them.
func (s *Service) announce(ctx context.Context, machineID string) {
	if err := s.Announce(ctx, machineID); err != nil {
		logNotAnnounced(machineID, err)
	}
}

func logNotAnnounced(machineID string, err error) {
	slog.Error("cannot tell the pages about a machine", "machine", machineID, "error", logsafe.Error(err))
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
		// The last authenticated report can be from a rejected connection.
		if s.readers != nil {
			if version, active := s.readers.ActiveVersion(row.ID); active {
				machine.EdgeVersion = new(reportedVersion(version))
			}
		}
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
