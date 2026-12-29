package idempotency

import "time"

// SetTimeout changes the limit for each access to the database.
func (s *Service) SetTimeout(limit time.Duration) { s.timeout = limit }
