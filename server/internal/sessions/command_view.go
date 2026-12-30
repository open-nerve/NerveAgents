package sessions

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/url"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

type checkedCommand struct{}

// checkView runs after login and origin checks, but before even looking up
// the idempotency key: an old answer can have been restored from a backup
// under the very same key and path. Decode once and retain the original
// bytes for the fingerprint.
func checkView[T any](s *Service, definition string, epoch func(T) protocol.ToolIdentifier) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.RawQuery == "" {
				next.ServeHTTP(w, r)
				return
			}
			invalid := apierr.New(protocol.ErrorCodeInvalidRequest, "invalid timeline view or epoch")
			view, ok := push.RequestedView(r.URL.RawQuery)
			q, err := url.ParseQuery(r.URL.RawQuery)
			if err != nil || !ok || view != push.Timeline || len(q) != 1 {
				httpx.WriteError(w, r, invalid)
				return
			}
			data, err := httpx.ReadBytes(w, r)
			if err != nil {
				httpx.WriteError(w, r, err)
				return
			}
			req, err := httpx.DecodeUniqueBody[T](definition, data)
			if err != nil {
				httpx.WriteError(w, r, err)
				return
			}
			if epoch(req) != s.epoch {
				httpx.WriteError(w, r, invalid)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(data))
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), checkedCommand{}, req)))
		})
	}
}
