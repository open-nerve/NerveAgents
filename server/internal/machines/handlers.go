package machines

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

// Routes adds the routes of the web page to r, which has to see to the login.
func (s *Service) Routes(r chi.Router) {
	r.Get("/machines", s.handleList)
	r.Get("/machines/{id}", s.handleGet)
	r.Patch("/machines/{id}", s.handleRename)
	r.Delete("/machines/{id}", s.handleRemove)
}

func (s *Service) handleList(w http.ResponseWriter, r *http.Request) {
	list, err := s.List(r.Context())
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if view, ok := push.RequestedView(r.URL.RawQuery); !ok {
		httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeInvalidRequest, "invalid machine view"))
		return
	} else if view == push.Timeline {
		for i, m := range list.Items {
			list.Items[i] = s.withReaders(m)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, list)
}

func (s *Service) handleGet(w http.ResponseWriter, r *http.Request) {
	id, err := httpx.PathID(r, "id", protocol.ErrorCodeMachineNotFound)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	machine, err := s.Get(r.Context(), id)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if view, ok := push.RequestedView(r.URL.RawQuery); !ok {
		httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeInvalidRequest, "invalid machine view"))
		return
	} else if view == push.Timeline {
		machine = s.withReaders(machine)
	}
	httpx.WriteJSON(w, http.StatusOK, machine)
}

func (s *Service) handleRename(w http.ResponseWriter, r *http.Request) {
	id, err := httpx.PathID(r, "id", protocol.ErrorCodeMachineNotFound)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	req, err := httpx.ReadBody[protocol.RenameRequest](w, r, "RenameRequest")
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	machine, err := s.Rename(r.Context(), id, req.Name)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, machine)
}

func (s *Service) handleRemove(w http.ResponseWriter, r *http.Request) {
	id, err := httpx.PathID(r, "id", protocol.ErrorCodeMachineNotFound)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if err := s.Remove(r.Context(), id); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
