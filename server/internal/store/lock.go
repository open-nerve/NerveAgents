package store

import (
	"context"
	"sync"
)

// sessionLocks holds a lock for each session that somebody is writing to. The
// zero value is ready to use.
type sessionLocks struct {
	mu      sync.Mutex // only for the map and the counts, never held for long
	entries map[string]*sessionLock
}

type sessionLock struct {
	taken chan struct{} // holds one item while a writer has the session
	users int           // the writer and those that wait; without any the entry goes
}

// lock waits until the session is free, or ctx is cancelled. Those who wait get
// it in the order in which they came.
func (l *sessionLocks) lock(ctx context.Context, sessionID string) (unlock func(), err error) {
	l.mu.Lock()
	entry := l.entries[sessionID]
	if entry == nil {
		entry = &sessionLock{taken: make(chan struct{}, 1)}
		if l.entries == nil {
			l.entries = map[string]*sessionLock{}
		}
		l.entries[sessionID] = entry
	}
	entry.users++
	l.mu.Unlock()

	select {
	case entry.taken <- struct{}{}:
		return func() {
			<-entry.taken
			l.leave(sessionID, entry)
		}, nil
	case <-ctx.Done():
		l.leave(sessionID, entry)
		return nil, ctx.Err()
	}
}

func (l *sessionLocks) leave(sessionID string, entry *sessionLock) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if entry.users--; entry.users == 0 {
		delete(l.entries, sessionID)
	}
}
