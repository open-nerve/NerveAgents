package httpx

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime"
	"runtime/debug"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// Recover answers with an internal error when next panics, and logs where that
// happened. What the handler panicked with may be content, so only its type is
// logged, unless the fault was found by the Go runtime.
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
			fault := fmt.Sprintf("%T", value)
			if found, ok := value.(runtime.Error); ok {
				fault = found.Error()
			}
			slog.Error("a request handler panicked", "method", r.Method, "fault", fault, "stack", string(debug.Stack()))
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
