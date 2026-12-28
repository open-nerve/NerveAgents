package httpx

import (
	"io"
	"net/http"
	"time"
)

// LimitBodyTime breaks the connection of clients that take longer than limit to
// send the body of a request. Handlers may work as long as they like once they
// have read it.
func LimitBodyTime(limit time.Duration) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Body != nil && r.Body != http.NoBody {
				conn := http.NewResponseController(w)
				// Fails only without a connection, as in tests. If the handler
				// does not read the body, the deadline stays: the server reads
				// the rest itself before it takes the next request.
				_ = conn.SetReadDeadline(time.Now().Add(limit))
				r.Body = &timedBody{ReadCloser: r.Body, conn: conn}
			}
			next.ServeHTTP(w, r)
		})
	}
}

// timedBody takes the deadline away at the end of the body. The server goes on
// reading then, to notice when the client goes away. Should that read run into
// the deadline, it would cancel the request.
type timedBody struct {
	io.ReadCloser
	conn *http.ResponseController
}

func (b *timedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err == io.EOF { //nolint:errorlint // readers return it as it is
		_ = b.conn.SetReadDeadline(time.Time{})
	}
	return n, err
}
