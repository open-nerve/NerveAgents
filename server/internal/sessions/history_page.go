package sessions

import (
	"cmp"
	"fmt"
	"slices"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// The protocol counts the items of all arrays together. A page with many
// short notes can hit that limit well before it reaches the byte limit.
func (h *historyRead) itemLimit() int {
	remaining := protocol.MaxListItems
	turns := map[string]bool{}
	for i, k := range h.keys {
		remaining -= 1 + h.nested[k.ID]
		if h.list == historyMain {
			if !turns[k.TurnID] {
				remaining--
				turns[k.TurnID] = true
			}
			if k.Kind == "notice" {
				remaining--
			} // allow an intersecting segment
		}
		if i > 0 && remaining < 0 {
			return i
		}
	}
	return len(h.keys)
}

// Try the entire candidate page first. A card can have grown since it
// was stored. Count actual encoded bytes, including the envelope, the
// navigation aids and any continuation cursor. A single item is indivisible.
func (h *historyRead) fit() (any, error) {
	low, high := 1, h.itemLimit()
	n := high
	var result any
	for {
		page, err := h.page(n)
		if err != nil {
			return nil, err
		}
		data, err := protocol.Marshal(page)
		if err != nil {
			return nil, err
		}
		if n <= 1 || len(data) <= h.budget {
			result = data
			low = n + 1
		} else {
			high = n - 1
		}
		if low > high {
			return result, nil
		}
		n = (low + high) / 2
	}
}

func (h *historyRead) page(n int) (any, error) {
	keys := h.keys[:n]
	if h.list == historyChanges {
		return h.changePage(keys)
	}

	// Page coordinates never count an auxiliary segment, nor do they
	// include the other views of the same session.
	ordered := slices.SortedFunc(slices.Values(keys), func(a, b historyKey) int { return cmp.Compare(a.ID, b.ID) })
	window := protocol.PageWindow{}
	if n > 0 {
		a, b := ordered[0].ID, ordered[n-1].ID
		window.First, window.Last = new(recordNumber(a)), new(recordNumber(b))
		window.HasBefore, window.HasAfter = h.first < a, h.last > b
	} else {
		window.HasBefore = h.position.After != nil && h.first != 0
		window.HasAfter = h.position.Before != nil && h.last != 0
	}

	switch h.list {
	case historyMembers:
		page := protocol.SegmentPage{
			Epoch: h.epoch, View: 2, Revision: revisionOf(h.revision), Page: window,
			Segment: h.segments[0], Records: make([]protocol.SegmentMember, 0, n),
		}
		for _, k := range ordered {
			row, err := h.row(k)
			if err != nil {
				return nil, err
			}
			page.Records = append(page.Records, protocol.SegmentMember(row))
		}
		return page, nil
	case historyPending:
		page := protocol.PendingPage{
			Epoch: h.epoch, View: 2, Revision: revisionOf(h.revision), Page: window,
			Records: make([]protocol.ApprovalRow, 0, n),
		}
		for _, k := range ordered {
			card, ok := h.pending[k.ID]
			if !ok {
				return nil, fmt.Errorf("missing pending card")
			}
			page.Records = append(page.Records, card)
		}
		return page, nil
	default:
		return h.mainPage(ordered, window)
	}
}

func (h *historyRead) mainPage(keys []historyKey, window protocol.PageWindow) (protocol.HistoryPage, error) {
	page := protocol.HistoryPage{
		Epoch: h.epoch, View: 2, Revision: revisionOf(h.revision), Page: window,
		Records: make([]protocol.HistoryRecord, 0, len(keys)), Turns: []protocol.TurnCoverage{}, Segments: []protocol.SegmentRow{},
	}
	seen := map[string]bool{}
	for _, k := range keys {
		row, err := h.row(k)
		if err != nil {
			return page, err
		}
		page.Records = append(page.Records, protocol.HistoryRecord(row))
		if !seen[k.TurnID] {
			seen[k.TurnID] = true
			turn, ok := h.turns[k.TurnID]
			if !ok {
				return page, fmt.Errorf("missing turn of history row")
			}
			page.Turns = append(page.Turns, turn)
		}
	}
	// A notice is always independent of the segment around it. Keep a
	// way to open that segment even if its first position was paged out.
	if len(keys) == 0 {
		return page, nil
	}
	for _, s := range h.segments {
		if number(s.RecordID) >= keys[0].ID {
			break
		}
		for _, k := range keys {
			if k.TurnID == s.TurnID && k.Kind == "notice" && (s.Body.ClosedBy == nil || k.ID < number(*s.Body.ClosedBy)) {
				page.Segments = append(page.Segments, s)
				break
			}
		}
	}
	return page, nil
}

func (h *historyRead) changePage(keys []historyKey) (protocol.ChangesPage, error) {
	page := protocol.ChangesPage{
		Epoch: h.epoch, View: 2, Revision: revisionOf(h.revision), Upper: revisionOf(h.upper),
		Changes: make([]protocol.TimelineChange, 0, len(keys)),
	}
	for _, k := range keys {
		row, err := h.row(k)
		if err != nil {
			return page, err
		}
		page.Changes = append(page.Changes, row)
	}
	if len(keys) < len(h.near) {
		last := keys[len(keys)-1]
		next := &protocol.ChangeCursor{Revision: revisionOf(last.Revision), Kind: protocol.ChangeCursorKind(last.Kind)}
		if last.Kind == "turn" {
			next.TurnID = &last.TurnID
		} else {
			next.RecordID = new(recordNumber(last.ID))
		}
		page.Next = next
	}
	return page, nil
}
