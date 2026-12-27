// Package httpapi serves the HTTP interface of the server.
package httpapi

import (
	"encoding/json"
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"
)

// Deps is what the router needs from the rest of the server.
type Deps struct {
	Checks  map[string]Check // dependencies reported by the health check, by name
	Version string
}

// NewRouter returns the handler for every HTTP request to the server.
func NewRouter(deps Deps) http.Handler {
	r := chi.NewRouter()
	r.Get("/healthz", healthHandler(deps))
	r.NotFound(func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusNotFound, "invalid_request", "not found")
	})
	return r
}

type errorBody struct {
	Error errorDetail `json:"error"`
}

type errorDetail struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, errorBody{Error: errorDetail{Code: code, Message: message}})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		// The status is already sent; all that is left is to record it.
		slog.Debug("writing the response failed", "error", err)
	}
}
