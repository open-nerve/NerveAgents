package machines

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"math"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// Hello checks who a connecting machine says it is. Without a rejection and an
// error it is accepted. A rejection is the answer to send. An error means that
// it could not be checked, which says nothing about the credential: the
// connection has to be closed without an answer, so that the machine tries
// again.
//
// The versions that an accepted or outdated machine reports are stored. An
// accepted one is not announced: whoever takes its connection does that.
func (s *Service) Hello(ctx context.Context, h *protocol.Hello) (*protocol.HelloRejected, error) {
	if !ids.Valid(h.MachineID) {
		return credentialInvalid(), nil
	}
	row, err := s.store.Read().GetMachine(ctx, h.MachineID)
	if errors.Is(err, pgx.ErrNoRows) {
		return credentialInvalid(), nil
	}
	if err != nil {
		return nil, fmt.Errorf("read the machine: %w", err)
	}
	if subtle.ConstantTimeCompare(ids.Hash(h.Credential), row.CredentialHash) != 1 {
		return credentialInvalid(), nil
	}
	current := h.ProtocolVersion == protocol.Version
	found := false
	err = s.store.TxToEnd(ctx, s.timeout, func(ctx context.Context, tx *store.Tx) error {
		n, err := tx.SetMachineVersions(ctx, dbgen.SetMachineVersionsParams{
			ID: h.MachineID, CredentialHash: row.CredentialHash, EdgeVersion: reportedVersion(h.EdgeVersion),
			// The protocol sets no upper limit, the column has one.
			ProtocolVersion: int32(min(h.ProtocolVersion, math.MaxInt32)), //nolint:gosec // at least 1
		})
		if err != nil {
			return fmt.Errorf("store the versions of the machine: %w", err)
		}
		found = n > 0
		if found && !current {
			tx.AfterCommit(func() { s.announce(ctx, h.MachineID) }) // it needs an upgrade now
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if !found {
		return credentialInvalid(), nil // removed in the meantime
	}
	if current {
		return nil, nil
	}
	required := protocol.Version
	return &protocol.HelloRejected{
		Type: protocol.HelloRejectedTypeHelloRejected, Reason: protocol.HelloRejectedReasonProtocolMismatch,
		Message: "the server speaks another version of the protocol", RequiredProtocolVersion: &required,
	}, nil
}

func credentialInvalid() *protocol.HelloRejected {
	return &protocol.HelloRejected{
		Type: protocol.HelloRejectedTypeHelloRejected, Reason: protocol.HelloRejectedReasonCredentialInvalid,
		Message: "the credential of this machine is not valid",
	}
}

// UpdateStatus stores what the machine has found on itself, and announces it.
// It returns store.ErrNotFound, and stores nothing, if there is no such machine
// or it is being removed.
func (s *Service) UpdateStatus(ctx context.Context, machineID string, status *protocol.MachineStatus) error {
	if !ids.Valid(machineID) {
		return store.ErrNotFound
	}
	system, err := json.Marshal(reportedOS(status.OS))
	if err != nil {
		return fmt.Errorf("encode the system of the machine: %w", err)
	}
	list, err := json.Marshal(reportedAgents(status.Agents))
	if err != nil {
		return fmt.Errorf("encode the agents of the machine: %w", err)
	}
	return s.store.TxToEnd(ctx, s.timeout, func(ctx context.Context, tx *store.Tx) error {
		n, err := tx.SetMachineStatus(ctx, dbgen.SetMachineStatusParams{ID: machineID, OS: system, Agents: list})
		if err != nil {
			return fmt.Errorf("store the status of the machine: %w", err)
		}
		if n == 0 {
			return store.ErrNotFound
		}
		tx.AfterCommit(func() {
			if s.readers != nil {
				s.readers.SetReaders(ctx, machineID, reportedReaders(status))
			}
			s.announce(ctx, machineID)
		})
		return nil
	})
}

// Seen notes that the machine has just been heard from. It returns
// store.ErrNotFound if there is no such machine or it is being removed, so that
// a connection that it still has can be closed.
func (s *Service) Seen(ctx context.Context, machineID string) error {
	if !ids.Valid(machineID) {
		return store.ErrNotFound
	}
	// It waits for the row if the credential has been revoked just after it began.
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	n, err := s.store.Read().SetMachineSeen(ctx, dbgen.SetMachineSeenParams{ID: machineID, Now: s.now()})
	if err != nil {
		return fmt.Errorf("store when the machine was seen: %w", err)
	}
	if n == 0 {
		return store.ErrNotFound
	}
	return nil
}
