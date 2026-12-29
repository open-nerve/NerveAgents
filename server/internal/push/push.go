// Package push names what the rest of the server tells the web pages, without
// knowing how it gets there.
package push

// Event is one message for the web pages.
type Event struct {
	SessionID string // only for the pages that watch this session; empty: for every page
	Message   any    // one of the …Push types of package protocol
}

// Publisher passes events on to the pages. Publish keeps their order and
// returns at once: it only puts them in a queue.
type Publisher interface {
	Publish(events ...Event)
}
