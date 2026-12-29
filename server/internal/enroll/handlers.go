package enroll

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// Routes adds the routes of the web page to r, which has to see to the login.
func (s *Service) Routes(r chi.Router) {
	r.Get("/enroll-codes", s.handleList)
	r.Post("/enroll-codes", s.handleCreate)
	r.Delete("/enroll-codes/{id}", s.handleRevoke)
}

// EdgeRoutes adds the route of the edge program, which needs no login: the code
// is what lets it in.
func (s *Service) EdgeRoutes(r chi.Router) {
	r.Post("/edge/enroll", s.handleEnroll)
}

func (s *Service) handleList(w http.ResponseWriter, r *http.Request) {
	list, err := s.List(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, list)
}

func (s *Service) handleCreate(w http.ResponseWriter, r *http.Request) {
	created, err := s.Create(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, created)
}

func (s *Service) handleRevoke(w http.ResponseWriter, r *http.Request) {
	id, err := httpx.PathID(r, "id", protocol.ErrorCodeEnrollCodeInvalid)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if err := s.Revoke(r.Context(), id); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Service) handleEnroll(w http.ResponseWriter, r *http.Request) {
	req, err := httpx.ReadOpenBody[protocol.EnrollRequest](w, r, "EnrollRequest")
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	response, err := s.Redeem(r.Context(), req)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, response)
}
