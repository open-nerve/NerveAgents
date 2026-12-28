package projects

import "time"

// SetDeleteTimeout changes how long the deletion of a project may take.
func (s *Service) SetDeleteTimeout(limit time.Duration) { s.deleteTimeout = limit }

// Followers is the number of calls of Remove that wait for the run of another.
func (s *Service) Followers(id string) int { return s.removals.Followers(id) }
