package commands

import "time"

// SetAfter replaces time.After, by which Run knows that a limit has been reached.
func (s *Service) SetAfter(after func(time.Duration) <-chan time.Time) { s.after = after }
