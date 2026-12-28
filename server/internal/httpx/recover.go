package httpx

import (
	"errors"
	"log/slog"
	"net/http"
	"runtime/debug"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// LogPanic logs what recover has returned, and where that happened. It is for the deferred
// function that has called recover.
func LogPanic(r *http.Request, value any) {
	slog.Error("a request handler panicked", "method", r.Method, "fault", logsafe.Panic(value), "stack", string(debug.Stack()))
}

// Recover answers with an internal error when next panics, and logs where that
// happened.
func Recover(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Keeps track of whether the answer has begun. Web sockets can still
		// take over the connection.
		answer := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		defer func() {
			value := recover()
			if value == nil {
				return
			}
			if err, ok := value.(error); ok && errors.Is(err, http.ErrAbortHandler) {
				panic(http.ErrAbortHandler) // the handler wants the connection to break, silently
			}
			LogPanic(r, value)
			if answer.Status() != 0 {
				// Too late for another answer. Without this the client would
				// take what it has got for the whole.
				panic(http.ErrAbortHandler)
			}
			WriteJSON(answer, http.StatusInternalServerError, protocol.ErrorBody{Error: internalError().Detail()})
		}()
		next.ServeHTTP(answer, r)
	})
}
