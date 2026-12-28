package machines

import "time"

// SetTimeout changes how long removing and announcing may take.
func (s *Service) SetTimeout(limit time.Duration) { s.timeout = limit }
