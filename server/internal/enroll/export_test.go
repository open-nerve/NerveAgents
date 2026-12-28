package enroll

// InstallCommand is the command for a code of the test's choosing.
func (s *Service) InstallCommand(code string) string { return s.installCommand(code) }
