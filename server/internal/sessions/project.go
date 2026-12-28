package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// This file is about the sessions of a project: which there are, and new ones.

func projectNotFound() error {
	return apierr.New(protocol.ErrorCodeProjectNotFound, "project not found")
}

// List returns the sessions of the project, the one that was used last first. If
// there is no such project, the error is project_not_found.
func (s *Service) List(ctx context.Context, projectID string) (protocol.SessionList, error) {
	if !ids.Valid(projectID) {
		return protocol.SessionList{}, projectNotFound()
	}
	rows, err := s.store.Read().ListSessionsWithTurn(ctx, projectID)
	if err != nil {
		return protocol.SessionList{}, fmt.Errorf("list the sessions: %w", err)
	}
	// The project last: if it is there now, its sessions were there before.
	_, err = s.store.Read().GetProject(ctx, projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.SessionList{}, projectNotFound()
	}
	if err != nil {
		return protocol.SessionList{}, fmt.Errorf("read the project: %w", err)
	}
	list := protocol.SessionList{Items: make([]protocol.Session, 0, len(rows))}
	for _, row := range rows {
		view, err := sessionWithTurnView(dbgen.GetSessionWithTurnRow(row))
		if err != nil {
			return protocol.SessionList{}, err
		}
		list.Items = append(list.Items, view)
	}
	return list, nil
}

// SessionsOf returns the ids of the sessions of the project, the oldest first. A
// project that does not exist has none.
func (s *Service) SessionsOf(ctx context.Context, projectID string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, s.options.Timeout)
	defer cancel()
	found, err := s.store.Read().ListSessionIDs(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("list the sessions of a project: %w", err)
	}
	return found, nil
}

// CloseProject keeps new sessions out of a project that is going to be deleted,
// until reopen is called: for Create it does not exist. A session that is being
// created at that moment can still appear. Only one caller at a time may close a
// project.
func (s *Service) CloseProject(projectID string) (reopen func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed[projectID] = true
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.closed, projectID)
	}
}

func (s *Service) isClosed(projectID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed[projectID]
}

// Create adds a session to the project, of which the machine learns with the first
// prompt. So it does not have to be online; what it has last reported about the
// agent must not speak against it. The other errors for the user are
// project_not_found and machine_not_found, also for those that are being deleted.
func (s *Service) Create(ctx context.Context, projectID string, agent protocol.AgentKind, chosen protocol.ChosenOptions) (protocol.Session, error) {
	if !ids.Valid(projectID) || s.isClosed(projectID) {
		return protocol.Session{}, projectNotFound()
	}
	options, err := protocol.Marshal(chosen)
	if err != nil {
		return protocol.Session{}, err
	}
	id := ids.New()
	var c *change
	err = s.store.NewSessionToEnd(ctx, s.options.Timeout, id, func(ctx context.Context, tx *store.Tx) error {
		if err := keepProjectFor(ctx, tx, projectID, agent); err != nil {
			return err
		}
		c = s.change(tx, id)
		err := tx.CreateSession(ctx, dbgen.CreateSessionParams{
			ID: id, ProjectID: projectID, Agent: string(agent), ChosenOptions: options, Now: c.now,
		})
		if err != nil {
			return fmt.Errorf("store the session: %w", err)
		}
		c.session = true
		c.logLater(slog.LevelInfo, "a session has been created", "project", projectID)
		return c.publish(ctx)
	})
	if err != nil {
		return protocol.Session{}, err
	}
	return *c.shown, nil
}

// keepProjectFor checks that the project can have a session with the agent, and
// keeps it from being deleted until the transaction has ended. Inserting without
// that would wait for as long as a project or its machine is being deleted.
func keepProjectFor(ctx context.Context, tx *store.Tx, id string, agent protocol.AgentKind) error {
	project, err := tx.GetProject(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return projectNotFound()
	}
	if err != nil {
		return fmt.Errorf("read the project: %w", err)
	}
	machine, err := tx.GetMachine(ctx, project.MachineID)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && len(machine.CredentialHash) == 0 {
		return apierr.New(protocol.ErrorCodeMachineNotFound, "machine not found")
	}
	if err != nil {
		return fmt.Errorf("read the machine: %w", err)
	}
	if err := checkAgent(machine.Agents, agent); err != nil {
		return err
	}
	kept, err := tx.KeepProject(ctx, id)
	if err != nil {
		return fmt.Errorf("keep the project: %w", err)
	}
	if kept == 0 {
		return projectNotFound()
	}
	return nil
}

// checkAgent says no only if what the machine has reported does. Before a turn the
// machine looks for itself.
func checkAgent(reported json.RawMessage, kind protocol.AgentKind) error {
	var agents []protocol.AgentStatus
	if err := json.Unmarshal(reported, &agents); err != nil {
		return fmt.Errorf("decode the agents of the machine: %T", err)
	}
	i := slices.IndexFunc(agents, func(agent protocol.AgentStatus) bool { return agent.Kind == kind })
	if i < 0 {
		return nil
	}
	agent := agents[i]
	switch {
	case !agent.Installed:
		return apierr.New(protocol.ErrorCodeAgentNotInstalled, "the agent is not installed on the machine")
	case agent.SignedIn != nil && !*agent.SignedIn:
		return apierr.New(protocol.ErrorCodeAgentNotSignedIn, "the agent is not signed in on the machine")
	case agent.Version != nil && agent.MinVersion != nil && isOlder(*agent.Version, *agent.MinVersion):
		return apierr.New(protocol.ErrorCodeAgentVersionTooOld, "the version of the agent on the machine is too old")
	}
	return nil
}

// isOlder compares versions number by number. A version that is not made of numbers
// and dots counts as new enough.
func isOlder(version, minimum string) bool {
	a, b := numbersOf(version), numbersOf(minimum)
	if a == nil || b == nil {
		return false
	}
	for len(a) < len(b) { // 1.2 is 1.2.0
		a = append(a, 0)
	}
	return slices.Compare(a, b) < 0
}

func numbersOf(version string) []uint64 {
	var numbers []uint64
	for part := range strings.SplitSeq(version, ".") {
		n, err := strconv.ParseUint(part, 10, 64)
		if err != nil {
			return nil
		}
		numbers = append(numbers, n)
	}
	return numbers
}
