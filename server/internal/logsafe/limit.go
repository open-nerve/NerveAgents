package logsafe

import (
	"sync"
	"time"
)

// Limit lets one line a second into the log. Every line that somebody without a login
// can cause as often as they like needs one. The zero value is ready to use.
type Limit struct {
	mu      sync.Mutex
	next    time.Time
	skipped int
}

// Allow reports whether a line may be logged now, and how many have been left out
// since the last one. The line should say so, as "not_logged".
func (l *Limit) Allow() (skipped int, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.Before(l.next) {
		l.skipped++
		return 0, false
	}
	skipped = l.skipped
	l.next, l.skipped = now.Add(time.Second), 0
	return skipped, true
}
