// Package idempotency lets clients repeat a request whose answer they have not
// got, without having it carried out twice.
package idempotency

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/stopping"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

const (
	header    = "Idempotency-Key"
	maxLength = 128
	kept      = 24 * time.Hour
)

// Service keeps the answers to requests by the keys that the clients gave them.
type Service struct {
	store   *store.Store
	now     func() time.Time
	timeout time.Duration // for each access to the database

	mu      sync.Mutex
	working map[string]*work // by key; what is stored without an answer and not here was left behind by a stopped server
}

// work is the first request with a key, while it is being answered.
type work struct {
	request []byte        // see fingerprint
	done    chan struct{} // closed when the answer is set
	answer  answer
}

// answer is what is repeated of an answer: neither the cookies nor any other
// header.
type answer struct {
	status int
	body   []byte
}

// New returns a Service.
func New(st *store.Store, now func() time.Time) *Service {
	return &Service{store: st, now: now, timeout: 10 * time.Second, working: map[string]*work{}}
}

// Wrap has next answer each request once. All requests need a key in the header
// Idempotency-Key. One that comes again gets the answer of the first time, and
// waits for it if necessary; if its content is another, it is refused. Keys are
// kept for a day.
//
// The context of next does not end when the client goes away, as the answer is for the
// client that comes back. An answer with the status 500 is not kept, so that the client
// can try again. next has to answer with JSON, or nothing.
//
// So a 500 says that nothing has changed. Where that is not certain, the answer is
// command_result_unknown, now and whenever the request comes again: if next panics; if the
// server stops, with which the context does end, see package stopping, as a command can be
// on its way to a machine; and if the database is lost during a commit, see
// store.ErrOutcomeUnknown.
func (s *Service) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key, err := keyOf(r)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		body, err := httpx.ReadBytes(w, r)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		request := fingerprint(r, body)
		found, first := s.join(key, request)
		if first {
			r := r.WithContext(stopping.Detach(r.Context()))
			r.Body = io.NopCloser(bytes.NewReader(body))
			s.carryOut(&recorder{header: w.Header()}, r, key, found, next)
			w.WriteHeader(found.answer.status)
			if len(found.answer.body) > 0 { // some statuses do not allow one
				_, _ = w.Write(found.answer.body) // the client may be gone
			}
			return
		}
		if !bytes.Equal(found.request, request) {
			httpx.WriteError(w, r, otherRequest())
			return
		}
		select {
		case <-found.done:
			httpx.WriteEncoded(w, found.answer.status, found.answer.body)
		case <-r.Context().Done():
			err := r.Context().Err()
			if stopping.Now(r.Context()) {
				err = apierr.OutcomeUnknown()
			}
			httpx.WriteError(w, r, err)
		}
	})
}

type sessionKey struct{} // of the context, for the id of the session

// OfSession is for the routes /sessions/{id} and below, and has to come before Wrap:
// the keys of their requests are deleted with the session, as its title can be in the
// answers. A session that does not exist, or is being deleted, makes no difference.
func OfSession(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if id := chi.URLParam(r, "id"); ids.Valid(id) {
			r = r.WithContext(context.WithValue(r.Context(), sessionKey{}, &id))
		}
		next.ServeHTTP(w, r)
	})
}

func keyOf(r *http.Request) (string, error) {
	keys := r.Header.Values(header)
	valid := len(keys) == 1 && len(keys[0]) >= 1 && len(keys[0]) <= maxLength
	for i := 0; valid && i < len(keys[0]); i++ {
		valid = keys[0][i] > ' ' && keys[0][i] <= '~'
	}
	if !valid {
		return "", apierr.New(protocol.ErrorCodeInvalidRequest,
			fmt.Sprintf("the request needs one %s of 1 to %d visible ASCII characters", header, maxLength))
	}
	return keys[0], nil
}

func otherRequest() error {
	return apierr.New(protocol.ErrorCodeInvalidRequest, "this "+header+" belongs to another request")
}

// fingerprint tells requests apart by their method, path and body.
func fingerprint(r *http.Request, body []byte) []byte {
	sum := sha256.New()
	// Namespace new commands separately even if an old page were to
	// copy the entire body. The validated body includes the epoch. Keep
	// the original bytes and the exact old fingerprint for legacy pages.
	if r.URL.Query().Get("view") == "2" {
		_, _ = sum.Write([]byte("view=2\n"))
	}
	// Neither a method nor an escaped path contains a line break.
	_, _ = fmt.Fprintf(sum, "%s\n%s\n", r.Method, r.URL.EscapedPath())
	_, _ = sum.Write(body)
	return sum.Sum(nil)
}

// join returns the work with this key. If there is none, it begins, and the caller
// is the first.
func (s *Service) join(key string, request []byte) (found *work, first bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if found := s.working[key]; found != nil {
		return found, false
	}
	begun := &work{request: request, done: make(chan struct{})}
	s.working[key] = begun
	return begun, true
}

// carryOut answers the first request with a key into response. It may have been
// answered before, if it is not in the memory of this server any more.
func (s *Service) carryOut(response *recorder, r *http.Request, key string, current *work, next http.Handler) {
	defer func() {
		if response.status == 0 { // begin has panicked; those that wait must not take this for a success
			httpx.WriteError(response, r, apierr.OutcomeUnknown())
		}
		current.answer = response.answer()
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.working, key)
		close(current.done)
	}()
	earlier, err := s.begin(r.Context(), key, current.request)
	if err != nil {
		httpx.WriteError(response, r, err)
		return
	}
	if earlier != nil {
		httpx.WriteEncoded(response, earlier.status, earlier.body)
		return
	}
	defer func() {
		panicked := recover()
		if panicked != nil {
			httpx.LogPanic(r, panicked)
		}
		if panicked != nil || stopping.Now(r.Context()) && response.status == http.StatusInternalServerError {
			*response = recorder{header: response.header}
			httpx.WriteError(response, r, apierr.OutcomeUnknown())
		}
		s.end(r.Context(), key, response.answer())
	}()
	next.ServeHTTP(response, r)
	response.WriteHeader(http.StatusOK) // which package http takes for granted if next says nothing
}

// begin stores the key, or returns the answer that is stored with it.
func (s *Service) begin(ctx context.Context, key string, request []byte) (*answer, error) {
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	now := s.now()
	forgotten := now.Add(-kept)
	row, err := s.store.Read().FindIdempotencyKey(ctx, dbgen.FindIdempotencyKeyParams{Key: key, After: forgotten})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		return nil, fmt.Errorf("look for the key of a request: %w", err)
	case !bytes.Equal(row.RequestHash, request):
		return nil, otherRequest()
	case row.Status == nil:
		return nil, apierr.OutcomeUnknown() // the server has stopped before it had an answer, or could not store it
	default:
		return &answer{int(*row.Status), row.Body}, nil
	}
	if err := s.store.Read().DeleteOldIdempotencyKeys(ctx, forgotten); err != nil {
		return nil, fmt.Errorf("delete the old keys of requests: %w", err)
	}
	session, _ := ctx.Value(sessionKey{}).(*string)
	err = s.store.Read().CreateIdempotencyKey(ctx, dbgen.CreateIdempotencyKeyParams{
		Key: key, RequestHash: request, CreatedAt: now, SessionID: session,
	})
	if err != nil {
		return nil, fmt.Errorf("store the key of a request: %w", err)
	}
	return nil, nil
}

// lastAttempts is how long end goes on once the server stops.
const lastAttempts = 500 * time.Millisecond

// end stores the answer with the key. If that fails, the request counts as one
// whose outcome is unknown.
//
// The client waits meanwhile, and as long as the database is not there it could not do
// anything with its answer. So end tries again until its time is over. If the database has
// started again while the request was waiting for a machine, all connections that were open
// are dead, which is only noticed one after the other. Even when the server stops there is
// some time for that, as the answer is known now.
func (s *Service) end(ctx context.Context, key string, a answer) {
	untilItStops, cancel := context.WithTimeout(stopping.Detach(ctx), s.timeout)
	defer cancel()
	err := s.keepTrying(untilItStops, key, a)
	if err != nil && stopping.Now(ctx) {
		last, cancel := context.WithTimeout(context.WithoutCancel(ctx), lastAttempts)
		defer cancel()
		err = s.keepTrying(last, key, a)
	}
	if err != nil {
		slog.Error("cannot keep the answer to a request", "status", a.status, "error", logsafe.Error(err))
	}
}

// keepTrying returns the last error when ctx has ended.
func (s *Service) keepTrying(ctx context.Context, key string, a answer) error {
	for {
		err := s.keep(ctx, key, a)
		if err == nil {
			return nil
		}
		select {
		case <-time.After(20 * time.Millisecond):
		case <-ctx.Done():
			return err
		}
	}
}

// keep can be repeated, even if nobody knows whether the database has carried it out.
func (s *Service) keep(ctx context.Context, key string, a answer) error {
	if a.status == http.StatusInternalServerError {
		return s.store.Read().DeleteIdempotencyKey(ctx, key)
	}
	return s.store.Read().StoreIdempotentAnswer(ctx, dbgen.StoreIdempotentAnswerParams{
		Key: key, Status: int32(a.status), Body: a.body, //nolint:gosec // three digits
	})
}

// Sweep deletes the keys that are older than a day, with their answers. New requests
// do so too, but there may be none for long.
func (s *Service) Sweep(ctx context.Context) {
	limited, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	err := s.store.Read().DeleteOldIdempotencyKeys(limited, s.now().Add(-kept))
	if err != nil && ctx.Err() == nil {
		slog.Error("cannot delete the old keys of requests", "error", logsafe.Error(err))
	}
}

// recorder holds back an answer, until it is stored.
type recorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
}

func (r *recorder) Write(p []byte) (int, error) {
	r.WriteHeader(http.StatusOK)
	return r.body.Write(p)
}

func (r *recorder) answer() answer { return answer{r.status, r.body.Bytes()} }
