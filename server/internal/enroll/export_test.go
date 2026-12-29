package enroll

import "time"

// SetTimeout changes how long a change may take.
func (s *Service) SetTimeout(limit time.Duration) { s.timeout = limit }

// InstallCommand is the command for a code of the test's choosing.
func (s *Service) InstallCommand(code string) string { return s.installCommand(code) }
