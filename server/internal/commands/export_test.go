package commands

import "time"

// SetAfter replaces time.After, by which Run knows that a limit has been reached.
func (s *Service) SetAfter(after func(time.Duration) <-chan time.Time) { s.after = after }

// Waiting is the number of commands that somebody waits for.
func (s *Service) Waiting() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.running)
}
