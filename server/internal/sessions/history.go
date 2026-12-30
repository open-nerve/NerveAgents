package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const (
	historyMain    = "main"
	historyMembers = "members"
	historyPending = "pending"
	historyChanges = "changes"
)

func invalidHistory() error {
	return apierr.New(protocol.ErrorCodeInvalidRequest, "unknown or invalid history position")
}

// Each request has exactly one kind of window. Only the first main page
// may discover the epoch. All other positions are scoped to that epoch.
type historyRequest struct {
	list     string
	segment  int64
	position protocol.HistoryQuery
	changes  protocol.ChangesQuery
}

func (s *Service) historyHandler(list string) handler {
	return func(_ http.ResponseWriter, r *http.Request, id string) (any, error) {
		req, err := readHistoryRequest(r, list, s.epoch)
		if err != nil {
			return nil, err
		}

		history := historyRead{historyRequest: req, id: id, epoch: s.epoch, limit: maxPageRecords, budget: maxPageSize}
		if n := s.options.HistoryRecords; n > 0 {
			history.limit = min(n, maxPageRecords)
		}
		if n := s.options.HistoryBytes; n > 0 {
			history.budget = min(n, maxPageSize)
		}
		ctx, cancel := context.WithTimeout(r.Context(), s.options.Timeout)
		defer cancel()
		err = s.store.Snapshot(ctx, func(q *dbgen.Queries) error {
			return history.read(ctx, q)
		})
		if err != nil {
			return nil, err
		}
		return history.fit()
	}
}

func readHistoryRequest(r *http.Request, list string, epoch protocol.ToolIdentifier) (historyRequest, error) {
	req := historyRequest{list: list}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || query.Get("view") != "2" {
		return req, invalidHistory()
	}
	fields := map[string]any{"view": 2}
	for key, values := range query {
		if len(values) != 1 || !utf8.ValidString(values[0]) {
			return req, invalidHistory()
		}
		switch key {
		case "view":
		case "next":
			cursor, ok := historyCursor(values[0])
			if !ok {
				return req, invalidHistory()
			}
			fields[key] = cursor
		case "epoch", "before", "after", "around", "upper":
			fields[key] = values[0]
		default:
			return req, invalidHistory()
		}
	}
	raw, err := protocol.Marshal(fields)
	if err != nil {
		return req, invalidHistory()
	}
	if list == historyChanges {
		req.changes, err = protocol.Decode[protocol.ChangesQuery]("ChangesQuery", raw)
		if err != nil || req.changes.Epoch != epoch {
			return req, invalidHistory()
		}
		return req, nil
	}
	req.position, err = protocol.Decode[protocol.HistoryQuery]("HistoryQuery", raw)
	if err != nil {
		return req, invalidHistory()
	}
	if e := req.position.Epoch; e == nil && list != historyMain || e != nil && *e != epoch {
		return req, invalidHistory()
	}
	if list == historyMembers {
		segment := chi.URLParam(r, "segmentId")
		req.segment, err = strconv.ParseInt(segment, 10, 64)
		if err != nil || req.segment < 1 || strconv.FormatInt(req.segment, 10) != segment {
			return req, invalidHistory()
		}
	}
	return req, nil
}

// next is a URL-encoded JSON object of strings. Reject repeated keys
// before the usual JSON decoder could silently choose a different position.
func historyCursor(raw string) (map[string]string, bool) {
	dec := json.NewDecoder(strings.NewReader(raw))
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return nil, false
	}
	cursor := map[string]string{}
	for dec.More() {
		token, err := dec.Token()
		key, ok := token.(string)
		if _, seen := cursor[key]; err != nil || !ok || seen {
			return nil, false
		}
		token, err = dec.Token()
		value, ok := token.(string)
		if err != nil || !ok {
			return nil, false
		}
		cursor[key] = value
	}
	if token, err := dec.Token(); err != nil || token != json.Delim('}') {
		return nil, false
	}
	_, err := dec.Token()
	return cursor, errors.Is(err, io.EOF)
}

// The schemas have already checked decimal notation and the int64 range.
func number[T ~string](v T) int64 { n, _ := strconv.ParseInt(string(v), 10, 64); return n }
func recordNumber(id int64) protocol.PositiveLong {
	return protocol.PositiveLong(strconv.FormatInt(id, 10))
}
func revisionOf(n int64) protocol.Revision { return protocol.Revision(strconv.FormatInt(n, 10)) }

type historyKey = dbgen.HistoryWindowRow

// near is ordered by priority, not presentation. Every prefix is a
// contiguous window. Only a bounded prefix gets materialized.
type historyRead struct {
	historyRequest
	id              string
	epoch           protocol.ToolIdentifier
	limit, budget   int
	revision, upper int64
	near            []historyKey
	first, last     int64 // include the probes just outside the window
	historyViews
}

func (h *historyRead) read(ctx context.Context, q *dbgen.Queries) error {
	session, err := q.GetSession(ctx, h.id)
	if errors.Is(err, pgx.ErrNoRows) {
		return apierr.SessionNotFound()
	}
	if err != nil {
		return err
	}
	h.revision = session.Revision
	if h.list == historyChanges {
		err = h.changed(ctx, q)
	} else {
		err = h.window(ctx, q)
	}
	if err != nil {
		return err
	}
	keys, err := h.bounded(ctx, q)
	if err != nil {
		return err
	}
	return h.load(ctx, q, keys)
}

func (h *historyRead) window(ctx context.Context, q *dbgen.Queries) error {
	// before (after) probes the original anchor on the right (left).
	// Around includes the target and takes alternating neighbors.
	n := int64(h.limit + 1)
	p := dbgen.HistoryWindowParams{Owner: h.id, List: h.list, Segment: h.segment}
	pos := h.position
	var anchor int64
	switch {
	case pos.Around != nil:
		anchor = number(*pos.Around)
		p.Pivot, p.Back, p.Ahead = anchor-1, n, n
	case pos.Before != nil:
		anchor = number(*pos.Before)
		p.Pivot, p.Back, p.Ahead = anchor-1, n, 1
	case pos.After != nil:
		anchor = number(*pos.After)
		p.Pivot, p.Back, p.Ahead = anchor, 1, n
	case h.list == historyMain:
		p.Pivot, p.Back = math.MaxInt64, n
	default:
		p.Ahead = n
	}
	keys, err := q.HistoryWindow(ctx, p)
	if err != nil {
		return err
	}
	if len(keys) > 0 {
		h.first, h.last = keys[0].ID, keys[len(keys)-1].ID
	}
	i := 0
	for i < len(keys) && keys[i].ID <= p.Pivot {
		i++
	}
	left, right := keys[:i], keys[i:]
	slices.Reverse(left)
	if anchor != 0 {
		side := right
		if pos.After != nil {
			side = left
		}
		if len(side) == 0 || side[0].ID != anchor {
			if h.list != historyPending || pos.Around != nil {
				return invalidHistory()
			}
			ok, err := q.HistoryHadCard(ctx, dbgen.HistoryHadCardParams{SessionID: h.id, RecordID: anchor})
			if err != nil {
				return err
			}
			if !ok {
				return invalidHistory()
			}
		}
	}
	switch {
	case pos.Around != nil:
		for i := 0; i < max(len(left), len(right)); i++ {
			if i < len(right) {
				h.near = append(h.near, right[i])
			}
			if i < len(left) {
				h.near = append(h.near, left[i])
			}
		}
	case p.Back == n:
		h.near = left
	default:
		h.near = right
	}
	return nil
}

func (h *historyRead) changed(ctx context.Context, q *dbgen.Queries) error {
	c := h.changes
	p := dbgen.HistoryChangesParams{Owner: h.id, Since: number(c.After), Until: h.revision, MaxRows: int64(h.limit + 1)}
	if p.Since > h.revision {
		return invalidHistory()
	}
	if next := c.Next; next != nil {
		p.Until = number(*c.Upper)
		p.AtRevision, p.AtKind = number(next.Revision), string(next.Kind)
		if p.Until > h.revision || p.AtRevision > p.Until || p.AtRevision <= p.Since {
			return invalidHistory()
		}
		if next.TurnID != nil {
			p.AtTurn = *next.TurnID
		} else {
			p.AtID = number(*next.RecordID)
		}
		ok, err := q.HistoryHasCursor(ctx, dbgen.HistoryHasCursorParams{
			Owner: h.id, AtID: p.AtID, AtTurn: p.AtTurn, AtRevision: p.AtRevision, AtKind: p.AtKind,
		})
		if err != nil {
			return err
		}
		if !ok {
			return invalidHistory()
		}
	}
	rows, err := q.HistoryChanges(ctx, p)
	if err != nil {
		return err
	}
	h.upper = p.Until
	for _, row := range rows {
		h.near = append(h.near, historyKey(row))
	}
	return nil
}

// Pick candidates without fetching their bodies. The actual encoded size
// (including cards, overviews, segment totals and cursors) is checked in fit.
func (h *historyRead) bounded(ctx context.Context, q *dbgen.Queries) ([]historyKey, error) {
	keys := h.near[:min(len(h.near), h.limit)]
	ids := make([]int64, 0, len(keys))
	for _, k := range keys {
		if k.ID != 0 && k.Kind != "segment" {
			ids = append(ids, k.ID)
		}
	}
	if len(ids) == 0 {
		return keys, nil
	}
	sizes, err := q.HistorySizes(ctx, dbgen.HistorySizesParams{SessionID: h.id, IDs: ids})
	if err != nil {
		return nil, err
	}
	costs := make(map[int64]int64, len(sizes))
	for _, row := range sizes {
		costs[row.ID] = row.Bytes
	}
	available := int64(h.budget)
	for i, k := range keys {
		available -= costs[k.ID]
		if i > 0 && available < 0 {
			return keys[:i], nil
		}
	}
	return keys, nil
}
