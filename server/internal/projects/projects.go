// Package projects keeps the projects: the directories on the machines in which
// the agents work.
package projects

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/runs"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// maxPath is the length of the longest path of a directory, in bytes.
const maxPath = 4096

// Service is the projects.
type Service struct {
	store    *store.Store
	commands *commands.Service
	sessions *sessions.Service
	now      func() time.Time

	removals runs.Group // by the ids of the projects

	timeout time.Duration // for each access to the database
	// For deleting a project, with what is left of its sessions.
	deleteTimeout time.Duration
}

// New returns a Service.
func New(st *store.Store, cmds *commands.Service, sessions *sessions.Service, now func() time.Time) *Service {
	return &Service{
		store: st, commands: cmds, sessions: sessions, now: now,
		timeout: 10 * time.Second, deleteTimeout: 10 * time.Minute,
	}
}

func view(row dbgen.Project) protocol.Project {
	return protocol.Project{ID: row.ID, MachineID: row.MachineID, Path: row.Path, Name: row.Name}
}

// List returns the projects of the machine, the oldest first. If there is no such
// machine, the error is machine_not_found.
func (s *Service) List(ctx context.Context, machineID string) (protocol.ProjectList, error) {
	if !ids.Valid(machineID) {
		return protocol.ProjectList{}, apierr.MachineNotFound()
	}
	rows, err := s.store.Read().ListProjects(ctx, machineID)
	if err != nil {
		return protocol.ProjectList{}, fmt.Errorf("list the projects: %w", err)
	}
	// The machine last: if it is there now, its projects were there before.
	_, err = s.store.Read().GetMachine(ctx, machineID)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.ProjectList{}, apierr.MachineNotFound()
	}
	if err != nil {
		return protocol.ProjectList{}, fmt.Errorf("read the machine: %w", err)
	}
	list := protocol.ProjectList{Items: make([]protocol.Project, 0, len(rows))}
	for _, row := range rows {
		list.Items = append(list.Items, view(row))
	}
	return list, nil
}

// Get returns one project. If there is none with this id, the error is
// project_not_found.
func (s *Service) Get(ctx context.Context, id string) (protocol.Project, error) {
	if !ids.Valid(id) {
		return protocol.Project{}, apierr.ProjectNotFound()
	}
	row, err := s.store.Read().GetProject(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.Project{}, apierr.ProjectNotFound()
	}
	if err != nil {
		return protocol.Project{}, fmt.Errorf("read the project: %w", err)
	}
	return view(row), nil
}

// Add has the machine check a directory and makes it a project. The machine follows
// symbolic links, so that each directory has one path; if there is a project with
// it already, the error is dir_duplicate. Without a name, the project is called like
// the directory. The other errors for the user are those of commands.Run, among them
// all that the machine has against the directory.
func (s *Service) Add(ctx context.Context, machineID, dir string, name *string) (protocol.Project, error) {
	if len(dir) > maxPath {
		return protocol.Project{}, apierr.New(protocol.ErrorCodeInvalidRequest, fmt.Sprintf("a path has at most %d bytes", maxPath))
	}
	if name != nil {
		checked, err := names.Check(*name)
		if err != nil {
			return protocol.Project{}, err
		}
		name = &checked
	}
	result, err := s.commands.Run(ctx, machineID, nil, protocol.CommandKindCheckDir, protocol.CheckDirParams{Path: dir})
	if err != nil {
		return protocol.Project{}, err
	}
	var checked protocol.CheckDirResult
	if err := json.Unmarshal(result, &checked); err != nil {
		return protocol.Project{}, fmt.Errorf("decode the result of a check_dir: %T", err)
	}
	if name == nil {
		last := cmp.Or(names.Fit(path.Base(checked.ResolvedPath)), checked.ResolvedPath)
		name = &last
	}
	row := dbgen.Project{ID: ids.New(), MachineID: machineID, Path: checked.ResolvedPath, Name: *name, CreatedAt: s.now()}
	err = s.store.TxToEnd(ctx, s.timeout, func(ctx context.Context, tx *store.Tx) error { return create(ctx, tx, row) })
	if err != nil {
		return protocol.Project{}, err
	}
	return view(row), nil
}

// create stores a project, and waits neither for a machine nor for a project that is
// being deleted, which can take minutes.
func create(ctx context.Context, tx *store.Tx, row dbgen.Project) error {
	if err := keepMachine(ctx, tx, row.MachineID); err != nil {
		return err
	}
	duplicate := apierr.New(protocol.ErrorCodeDirDuplicate, "the machine has a project in this directory already")
	// Looked up first, as inserting would wait if that project is being deleted.
	found, err := tx.IsProjectPath(ctx, dbgen.IsProjectPathParams{MachineID: row.MachineID, Path: row.Path})
	if err != nil {
		return fmt.Errorf("look for a project in the directory: %w", err)
	}
	if found {
		return duplicate
	}
	created, err := tx.CreateProject(ctx, dbgen.CreateProjectParams(row))
	if err != nil {
		return fmt.Errorf("store the project: %w", err)
	}
	if created == 0 {
		return duplicate // somebody else was a little faster
	}
	tx.AfterCommit(func() { slog.Info("a project has been added", "project", row.ID, "machine", row.MachineID) })
	return nil
}

func keepMachine(ctx context.Context, tx *store.Tx, id string) error {
	_, err := tx.KeepMachine(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return apierr.MachineNotFound()
	}
	if err != nil {
		return fmt.Errorf("keep the machine: %w", err)
	}
	return nil
}

// keepMachineOf keeps the machine of the project from being deleted until the
// transaction has ended. That has to come before anything that locks the project: the
// deletion takes the machine first, and its projects later. If it has begun already,
// the error is machine_not_found.
func keepMachineOf(ctx context.Context, tx *store.Tx, projectID string) error {
	project, err := tx.GetProject(ctx, projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return apierr.ProjectNotFound()
	}
	if err != nil {
		return fmt.Errorf("read the project: %w", err)
	}
	return keepMachine(ctx, tx, project.MachineID)
}

// Rename gives the project another name, by the rule of names.Check. If the project
// is being removed, the error is project_not_found, and machine_not_found if its
// machine is; it does not wait for either.
func (s *Service) Rename(ctx context.Context, id, name string) (protocol.Project, error) {
	name, err := names.Check(name)
	if err != nil {
		return protocol.Project{}, err
	}
	if !ids.Valid(id) || s.removals.Running(id) {
		return protocol.Project{}, apierr.ProjectNotFound()
	}
	var row dbgen.Project
	err = s.store.TxToEnd(ctx, s.timeout, func(ctx context.Context, tx *store.Tx) error {
		if err := keepMachineOf(ctx, tx, id); err != nil {
			return err
		}
		kept, err := tx.KeepProject(ctx, id)
		if err != nil {
			return fmt.Errorf("keep the project: %w", err)
		}
		if kept == 0 {
			return apierr.ProjectNotFound()
		}
		row, err = tx.RenameProject(ctx, dbgen.RenameProjectParams{ID: id, Name: name})
		if err != nil {
			return fmt.Errorf("rename the project: %w", err)
		}
		return nil
	})
	return view(row), err
}

// Options returns what a new session in the project can choose from, as the agent
// says at this moment. The errors for the user are those of commands.Run.
func (s *Service) Options(ctx context.Context, id string, agent protocol.AgentKind) (protocol.SessionOptions, error) {
	// The time that the machine takes does not count.
	reading, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	project, err := s.Get(reading, id)
	if err != nil {
		return protocol.SessionOptions{}, err
	}
	result, err := s.commands.Run(ctx, project.MachineID, nil, protocol.CommandKindListOptions,
		protocol.ListOptionsParams{Agent: agent, Cwd: project.Path})
	if err != nil {
		return protocol.SessionOptions{}, err
	}
	var listed protocol.ListOptionsResult
	if err := json.Unmarshal(result, &listed); err != nil {
		return protocol.SessionOptions{}, fmt.Errorf("decode the result of a list_options: %T", err)
	}
	return listed.Options, nil
}
