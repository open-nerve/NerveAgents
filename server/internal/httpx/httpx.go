// Package httpx is the common format of the HTTP interface: how requests are
// read, and how answers and errors are written.
package httpx

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// The sizes of the largest request bodies, in bytes.
const (
	maxBody     = 1 << 20
	maxOpenBody = 16 << 10 // of requests that anybody can make, as the server holds all of it
)

// WriteJSON answers with body as JSON.
func WriteJSON(w http.ResponseWriter, status int, body any) {
	// Encoded before the status is sent, which could not be taken back.
	encoded, err := protocol.Marshal(body)
	if err != nil {
		slog.Error("cannot encode an answer", "error", err)
		status = http.StatusInternalServerError
		encoded, _ = protocol.Marshal(protocol.ErrorBody{Error: internalError().Detail()}) // texts only, which cannot fail
	}
	WriteEncoded(w, status, encoded)
}

// WriteEncoded answers with body, which is JSON already, or empty.
func WriteEncoded(w http.ResponseWriter, status int, body []byte) {
	if len(body) > 0 {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Content-Type-Options", "nosniff")
	}
	// Answers are private, and may carry the cookie of the login.
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if len(body) == 0 {
		return // some statuses do not allow one
	}
	if _, err := w.Write(body); err != nil {
		// The status is already sent; all that is left is to record it.
		slog.Debug("writing the response failed", "error", err)
	}
}

// WriteError answers with err. An *apierr.Error is for the user, and its code
// decides about the status. Any other error is a fault of the server: it goes to
// the log, and the user learns no more than that it happened.
//
// Clients take a 500 for a request that has changed nothing, and repeat it. So
// store.ErrOutcomeUnknown is answered with command_result_unknown.
func WriteError(w http.ResponseWriter, r *http.Request, err error) {
	var (
		forUser  *apierr.Error
		specific *statusError
	)
	unknown := errors.Is(err, store.ErrOutcomeUnknown)
	if unknown || !errors.As(err, &forUser) {
		level := slog.LevelError
		if errors.Is(err, context.Canceled) && r.Context().Err() != nil {
			level = slog.LevelDebug // the client did not wait for the answer, or the server stops
		}
		// The pattern of the path, as the path itself is content.
		if skipped, ok := logsafe.RequestFailure(r.Context(), err); ok {
			slog.Log(r.Context(), level, "a request failed", "method", r.Method, "route", r.Pattern, "error", logsafe.Error(err), "not_logged", skipped)
		}
		forUser = internalError()
		if unknown {
			forUser = apierr.OutcomeUnknown()
		}
	}
	status := statusOf(forUser.Code)
	if errors.As(err, &specific) {
		status = specific.status
	}
	WriteJSON(w, status, protocol.ErrorBody{Error: forUser.Detail()})
}

func internalError() *apierr.Error {
	return apierr.New(protocol.ErrorCodeInternal, "the server failed; its log says why")
}

func statusOf(code protocol.ErrorCode) int {
	switch code {
	case protocol.ErrorCodeInvalidRequest:
		return http.StatusBadRequest
	case protocol.ErrorCodeUnauthorized:
		return http.StatusUnauthorized
	case protocol.ErrorCodePasswordIncorrect, protocol.ErrorCodeOriginMismatch:
		return http.StatusForbidden
	case protocol.ErrorCodeMachineNotFound, protocol.ErrorCodeProjectNotFound, protocol.ErrorCodeSessionNotFound:
		return http.StatusNotFound
	case protocol.ErrorCodeMachineOffline, protocol.ErrorCodeTurnInProgress, protocol.ErrorCodeNoTurnInProgress,
		protocol.ErrorCodeApprovalNotPending, protocol.ErrorCodeDirDuplicate,
		protocol.ErrorCodeEnrollCodeInvalid, protocol.ErrorCodeEnrollCodeExpired,
		protocol.ErrorCodeEnrollCodeUsed, protocol.ErrorCodeEnrollCodeRevoked:
		return http.StatusConflict
	case protocol.ErrorCodeRateLimited:
		return http.StatusTooManyRequests
	case protocol.ErrorCodeInternal, protocol.ErrorCodeStorageError:
		return http.StatusInternalServerError
	case protocol.ErrorCodeCommandUndelivered, protocol.ErrorCodeCommandResultUnknown:
		return http.StatusGatewayTimeout
	default:
		return http.StatusUnprocessableEntity
	}
}

// statusError is an invalid_request with a more specific status than 400.
type statusError struct {
	err    *apierr.Error
	status int
}

func (e *statusError) Error() string { return e.err.Error() }

func (e *statusError) Unwrap() error { return e.err }

func invalidRequest(status int, message string) error {
	return &statusError{apierr.New(protocol.ErrorCodeInvalidRequest, message), status}
}

// ReadBytes reads the body of the request. Its errors are for WriteError.
func ReadBytes(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	return readUpTo(maxBody, w, r)
}

func readUpTo(limit int64, w http.ResponseWriter, r *http.Request) ([]byte, error) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		return nil, invalidRequest(http.StatusRequestEntityTooLarge, fmt.Sprintf("the request body is larger than %d bytes", limit))
	case err != nil:
		return nil, invalidRequest(http.StatusBadRequest, "the request body ended early")
	}
	return data, nil
}

// ReadBody reads the body of the request, checks it against the definition of
// the protocol with that name, and fills a T from it. Its errors are for
// WriteError and quote nothing of the body.
func ReadBody[T any](w http.ResponseWriter, r *http.Request, definition string) (T, error) {
	var none T
	data, err := ReadBytes(w, r)
	if err != nil {
		return none, err
	}
	return DecodeBody[T](definition, data)
}

// ReadOpenBody is ReadBody for the routes that need no login: it takes much less.
func ReadOpenBody[T any](w http.ResponseWriter, r *http.Request, definition string) (T, error) {
	var none T
	data, err := readUpTo(maxOpenBody, w, r)
	if err != nil {
		return none, err
	}
	return DecodeBody[T](definition, data)
}

// DecodeBody is ReadBody for a body that has been read already.
func DecodeBody[T any](definition string, data []byte) (T, error) {
	var none T
	body, err := protocol.Decode[T](definition, data)
	var invalid *protocol.Error
	if errors.As(err, &invalid) {
		return none, invalidRequest(http.StatusBadRequest, "the request body is not valid: "+invalid.Error())
	}
	return body, err
}

// PathID returns the id in the place of the path that is called name. A text
// that is no id cannot exist: the error then has the code notFound.
func PathID(r *http.Request, name string, notFound protocol.ErrorCode) (string, error) {
	id := chi.URLParam(r, name)
	if !ids.Valid(id) {
		return "", apierr.New(notFound, strings.ReplaceAll(string(notFound), "_", " "))
	}
	return id, nil
}

// WithID returns the handler for a path with an {id}, which it hands to fn; see
// PathID. The answer is what fn returns, with status, or nothing with 204, or the
// error. fn has the ResponseWriter only to read the body.
func WithID(status int, notFound protocol.ErrorCode, fn func(w http.ResponseWriter, r *http.Request, id string) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, err := PathID(r, "id", notFound)
		if err != nil {
			WriteError(w, r, err)
			return
		}
		body, err := fn(w, r, id)
		switch {
		case err != nil:
			WriteError(w, r, err)
		case status == http.StatusNoContent:
			w.WriteHeader(status)
		default:
			WriteJSON(w, status, body)
		}
	}
}

// NotFound answers a request for a path that does not exist.
func NotFound(w http.ResponseWriter, r *http.Request) {
	WriteError(w, r, invalidRequest(http.StatusNotFound, "not found"))
}

// MethodNotAllowed answers a request for a path that exists, but not with this
// method.
func MethodNotAllowed(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Allow", strings.Join(allowedMethods(r), ", "))
	WriteError(w, r, invalidRequest(http.StatusMethodNotAllowed, "method not allowed"))
}

func allowedMethods(r *http.Request) []string {
	var allowed []string
	routes := chi.RouteContext(r.Context()).Routes
	path := cmp.Or(r.URL.RawPath, r.URL.Path) // as chi does
	for _, method := range []string{
		http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete,
	} {
		if routes.Match(chi.NewRouteContext(), method, path) {
			allowed = append(allowed, method)
		}
	}
	return allowed
}
