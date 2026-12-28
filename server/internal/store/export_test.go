package store

import "time"

// SetEndTimeout changes how long ending a transaction may take.
func (s *Store) SetEndTimeout(limit time.Duration) { s.endTimeout = limit }

// Writers counts the writer that has the session and those that wait for it.
func (s *Store) Writers(sessionID string) int {
	s.sessions.mu.Lock()
	defer s.sessions.mu.Unlock()
	if entry := s.sessions.entries[sessionID]; entry != nil {
		return entry.users
	}
	return 0
}
