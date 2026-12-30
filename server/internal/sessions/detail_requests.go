package sessions

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const (
	maxDetailReads   = 32
	maxPerLogin      = 2
	detailInterval   = time.Second / 2
	detailBurst      = 8
	maxDetailBuckets = 1024
)

// Details tracks HTTP reads until their final check. It never holds a
// response body. Both the registry and the short-lived rate limits are
// bounded. An idle login loses its entry after recovering its burst.
type Details struct {
	gateway *edgegw.Gateway
	valid   func(context.Context, string) (bool, error)
	now     func() time.Time

	mu      sync.Mutex
	stopped bool
	waiters map[*detailRequest]bool
	buckets map[string]time.Time // when a login will have its full burst back
}

type detailRequest struct {
	ctx            context.Context
	cancel         context.CancelCauseFunc
	login, session string
	project        string // after bind, guarded by Details.mu
	record         int64
}

type interruption protocol.ToolReadFailure

func (e interruption) Error() string { return string(e) }

func (q *detailRequest) interrupted() protocol.ToolReadFailure {
	cause := context.Cause(q.ctx)
	var why interruption
	switch {
	case cause == nil:
		return ""
	case errors.As(cause, &why):
		return protocol.ToolReadFailure(why)
	case errors.Is(cause, context.DeadlineExceeded):
		return "timeout"
	default:
		return "cancelled"
	}
}

// EnableDetails connects the read path before the server accepts any requests.
func (s *Service) EnableDetails(g *edgegw.Gateway, valid func(context.Context, string) (bool, error)) *Details {
	s.details = newDetails(g, valid, s.now)
	return s.details
}

func newDetails(g *edgegw.Gateway, valid func(context.Context, string) (bool, error), now func() time.Time) *Details {
	return &Details{gateway: g, valid: valid, now: now, waiters: make(map[*detailRequest]bool), buckets: make(map[string]time.Time)}
}

func (d *Details) begin(ctx context.Context, login, session string) (*detailRequest, protocol.ToolReadFailure) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.stopped {
		return nil, "cancelled"
	}
	if len(d.waiters) >= maxDetailReads {
		return nil, "busy"
	}
	count := 0
	for q := range d.waiters {
		if q.login == login {
			count++
		}
	}
	if count >= maxPerLogin {
		return nil, "busy"
	}
	now := d.now()
	for id, until := range d.buckets {
		if !until.After(now) {
			delete(d.buckets, id)
		}
	}
	next, known := d.buckets[login]
	if !known {
		if len(d.buckets) >= maxDetailBuckets {
			return nil, "busy"
		}
		next = now
	}
	next = next.Add(detailInterval)
	if next.Sub(now) > detailBurst*detailInterval {
		return nil, "busy"
	}
	d.buckets[login] = next

	ctx, cancel := context.WithCancelCause(ctx)
	q := &detailRequest{ctx: ctx, cancel: cancel, login: login, session: session}
	d.waiters[q] = true
	return q, ""
}

func (d *Details) bind(q *detailRequest, project string, record int64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	q.project, q.record = project, record
}

func (d *Details) end(q *detailRequest) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.waiters, q)
	q.cancel(nil)
}

// Revoke ends every pending read of these logins, including those still
// checking access and those that have received a reply but not returned it.
func (d *Details) Revoke(ids []string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, id := range ids {
		delete(d.buckets, id)
	}
	for q := range d.waiters {
		if slices.Contains(ids, q.login) {
			q.cancel(interruption("cancelled"))
		}
	}
}

// Stop cuts short the wait even while the server gives regular commands time
// to finish. New requests cannot replace the cancelled ones.
func (d *Details) Stop() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopped = true
	for q := range d.waiters {
		q.cancel(interruption("cancelled"))
	}
	clear(d.waiters)
	clear(d.buckets)
}

func (d *Details) removeProject(project string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for q := range d.waiters {
		if q.project == project {
			q.cancel(interruption("deleted"))
		}
	}
}

func (d *Details) removeSession(session string) {
	d.invalidate(session, nil, "deleted")
}

func (d *Details) invalidate(session string, records []int64, why protocol.ToolReadFailure) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for q := range d.waiters {
		if q.session == session && (records == nil || slices.Contains(records, q.record)) {
			q.cancel(interruption(why))
		}
	}
}

// Never revoke on a transaction that might roll back.
func (c *change) invalidateDetails(ids []int64, why protocol.ToolReadFailure) {
	if c.details != nil && len(ids) > 0 {
		c.tx.AfterCommit(func() { c.details.invalidate(c.sessionID, ids, why) })
	}
}
