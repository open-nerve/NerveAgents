package auth

import "time"

// MakeHashesCheap keeps tests that are not about the hashes fast.
func (s *Service) MakeHashesCheap() { s.passwords.cost = cost{memory: 8, rounds: 1, lanes: 1} }

// AroundHashes has around called for each hash that is computed, in its place;
// around calls compute.
func (s *Service) AroundHashes(around func(compute func())) {
	original := s.passwords.compute
	s.passwords.compute = func(password, salt []byte, c cost) (key []byte) {
		around(func() { key = original(password, salt, c) })
		return key
	}
}

// CountedFailures is the number of wrong passwords that count at the moment,
// together with those that are still being checked.
func (s *Service) CountedFailures() int {
	s.failures.mu.Lock()
	defer s.failures.mu.Unlock()
	total := 0
	for _, times := range s.failures.times {
		total += len(times)
	}
	return total
}

// SetReadTimeout changes how long it may take to look for a login or the password.
func (s *Service) SetReadTimeout(limit time.Duration) { s.readTimeout = limit }

// SetWriteTimeout changes how long a change to the logins may take.
func (s *Service) SetWriteTimeout(limit time.Duration) { s.writeTimeout = limit }
