package projects

import (
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

type handler = func(w http.ResponseWriter, r *http.Request, id string) (any, error)

// Routes adds the routes of the web page to r, which has to see to the login. once
// is idempotency.Service.Wrap, for those that must not be carried out twice. The
// sessions of a project have their routes in package sessions.
func (s *Service) Routes(r chi.Router, once func(http.Handler) http.Handler) {
	machine := func(status int, fn handler) http.HandlerFunc {
		return httpx.WithID(status, protocol.ErrorCodeMachineNotFound, fn)
	}
	project := func(status int, fn handler) http.HandlerFunc {
		return httpx.WithID(status, protocol.ErrorCodeProjectNotFound, fn)
	}
	r.Get("/machines/{id}/projects", machine(http.StatusOK, s.handleList))
	r.With(once).Post("/machines/{id}/projects", machine(http.StatusCreated, s.handleAdd))
	r.Get("/projects/{id}", project(http.StatusOK, s.handleGet))
	r.Patch("/projects/{id}", project(http.StatusOK, s.handleRename))
	r.Delete("/projects/{id}", project(http.StatusNoContent, s.handleRemove))
	r.Get("/projects/{id}/options", project(http.StatusOK, s.handleOptions))
}

func (s *Service) handleList(_ http.ResponseWriter, r *http.Request, machineID string) (any, error) {
	return s.List(r.Context(), machineID)
}

func (s *Service) handleAdd(w http.ResponseWriter, r *http.Request, machineID string) (any, error) {
	data, err := httpx.ReadBytes(w, r)
	if err != nil {
		return nil, err
	}
	req, err := httpx.DecodeBody[protocol.CreateProjectRequest]("CreateProjectRequest", data)
	if err != nil {
		return nil, err
	}
	// Decoding leaves out every U+0000, which would make it another directory.
	var typed map[string]any
	if err := json.Unmarshal(data, &typed); err != nil {
		return nil, err
	}
	if path, _ := typed["path"].(string); path != req.Path {
		return nil, apierr.New(protocol.ErrorCodeInvalidRequest, "a path cannot contain U+0000")
	}
	return s.Add(r.Context(), machineID, req.Path, req.Name)
}

func (s *Service) handleGet(_ http.ResponseWriter, r *http.Request, id string) (any, error) {
	return s.Get(r.Context(), id)
}

func (s *Service) handleRename(w http.ResponseWriter, r *http.Request, id string) (any, error) {
	req, err := httpx.ReadBody[protocol.RenameRequest](w, r, "RenameRequest")
	if err != nil {
		return nil, err
	}
	return s.Rename(r.Context(), id, req.Name)
}

func (s *Service) handleRemove(_ http.ResponseWriter, r *http.Request, id string) (any, error) {
	return nil, s.Remove(r.Context(), id)
}

func (s *Service) handleOptions(_ http.ResponseWriter, r *http.Request, id string) (any, error) {
	agent, err := protocol.Marshal(r.URL.Query().Get("agent"))
	if err != nil {
		return nil, err
	}
	if protocol.Validate("AgentKind", agent) != nil {
		return nil, apierr.New(protocol.ErrorCodeInvalidRequest, "there is no such agent")
	}
	return s.Options(r.Context(), id, protocol.AgentKind(r.URL.Query().Get("agent")))
}
