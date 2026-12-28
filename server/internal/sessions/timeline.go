package sessions

import (
	"context"
	"errors"
	"fmt"
	"math"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// What a page of the timeline has at most. A record that is larger by itself is a
// page of its own.
const (
	maxPageRecords = 200
	maxPageSize    = 8 << 20 // of the bodies together, in bytes
)

// page returns records of the session in the order of their ids: those right before
// the record with the id before, or those right after the one with the id after, or
// the latest ones if both are 0. HasMore says whether there are more in that
// direction.
func (s *Service) page(ctx context.Context, sessionID string, before, after int64) (protocol.RecordPage, error) {
	if !ids.Valid(sessionID) {
		return protocol.RecordPage{}, apierr.SessionNotFound()
	}
	// The sizes first, as the bodies of 200 records can be 200 MiB.
	near, err := s.recordsNear(ctx, sessionID, before, after)
	if err != nil {
		return protocol.RecordPage{}, fmt.Errorf("look for the records of a page: %w", err)
	}
	size, chosen := 0, []int64{}
	for _, record := range near[:min(len(near), maxPageRecords)] {
		size += int(record.BodySize)
		if len(chosen) > 0 && size > maxPageSize {
			break
		}
		chosen = append(chosen, record.ID)
	}
	rows, err := s.store.Read().ListTimelineRecords(ctx, chosen)
	if err != nil {
		return protocol.RecordPage{}, fmt.Errorf("read the records of a page: %w", err)
	}
	// The session last: if it is there now, nothing of it was missing before.
	_, err = s.store.Read().GetSession(ctx, sessionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.RecordPage{}, apierr.SessionNotFound()
	}
	if err != nil {
		return protocol.RecordPage{}, fmt.Errorf("read the session: %w", err)
	}
	page := protocol.RecordPage{Records: make([]protocol.TimelineRecord, 0, len(rows)), HasMore: len(chosen) < len(near)}
	for _, row := range rows {
		record, err := timelineRecord(row)
		if err != nil {
			return protocol.RecordPage{}, err
		}
		page.Records = append(page.Records, record)
	}
	return page, nil
}

// recordsNear returns the records that a page could have, and one more if there is
// one, the nearest first.
func (s *Service) recordsNear(ctx context.Context, sessionID string, before, after int64) ([]dbgen.ListRecordSizesBeforeRow, error) {
	if after == 0 {
		if before == 0 {
			before = math.MaxInt64
		}
		return s.store.Read().ListRecordSizesBefore(ctx, dbgen.ListRecordSizesBeforeParams{SessionID: sessionID, ID: before, Max: maxPageRecords + 1})
	}
	rows, err := s.store.Read().ListRecordSizesAfter(ctx, dbgen.ListRecordSizesAfterParams{SessionID: sessionID, ID: after, Max: maxPageRecords + 1})
	near := make([]dbgen.ListRecordSizesBeforeRow, len(rows))
	for i, row := range rows {
		near[i] = dbgen.ListRecordSizesBeforeRow(row)
	}
	return near, err
}
