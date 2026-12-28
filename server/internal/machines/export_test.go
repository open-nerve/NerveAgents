package machines

import "time"

// SetTimeout changes how long a change and an announcement may take.
func (s *Service) SetTimeout(limit time.Duration) { s.timeout = limit }

// SetDeleteTimeout changes how long the deletion of a removed machine may take.
func (s *Service) SetDeleteTimeout(limit time.Duration) { s.deleteTimeout = limit }

// Followers is the number of calls of Remove that wait for the run of another.
func (s *Service) Followers(id string) int { return s.removals.Followers(id) }
