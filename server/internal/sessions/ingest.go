package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// Records stores what a machine reports about a session, and returns the answer to
// send: a RecordsAck for all of the records, which are committed then, or a
// SessionGone if the machine has no such session. A record that is there already,
// that does not go together with what is there, or that the database refuses, is
// left out and confirmed all the same: the machine would report it for ever.
//
// An error means that the database does not work, and that there is no answer: the
// connection has to be closed, so that the machine reports the records again.
func (s *Service) Records(ctx context.Context, machineID string, m *protocol.Records) (protocol.CenterToEdge, error) {
	err := s.storeRecords(ctx, machineID, m.SessionID, m.Records)
	if store.IsContentError(err) {
		err = s.storeOneByOne(ctx, machineID, m.SessionID, m.Records)
	}
	if errors.Is(err, store.ErrNotFound) {
		return &protocol.SessionGone{Type: protocol.SessionGoneTypeSessionGone, SessionID: m.SessionID}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store the records of a session: %w", err)
	}
	last := 0
	for _, r := range m.Records {
		last = max(last, r.Seq)
	}
	return &protocol.RecordsAck{Type: protocol.RecordsAckTypeRecordsAck, SessionID: m.SessionID, AckedSeq: last}, nil
}

// storeOneByOne gives each record a transaction of its own, after the database has
// refused one of them, to find out which. Each has the full limit for the database,
// and stays stored whatever happens to the next.
func (s *Service) storeOneByOne(ctx context.Context, machineID, sessionID string, records []protocol.DurableRecord) error {
	for i, r := range records {
		one := records[i : i+1]
		err := s.storeRecords(ctx, machineID, sessionID, one)
		if store.IsContentError(err) {
			slog.Error("the database refuses a record", "machine", machineID, "session", sessionID,
				"seq", r.Seq, "kind", r.Kind, "error", logsafe.Error(err))
			err = s.write(ctx, machineID, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
				return c.countAsHandled(ctx, machineID, before.LastSeq, one)
			})
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// storeRecords stores the records in one transaction, or none of them.
func (s *Service) storeRecords(ctx context.Context, machineID, sessionID string, records []protocol.DurableRecord) error {
	return s.write(ctx, machineID, sessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		stored, err := c.storedSeqs(ctx, records)
		if err != nil {
			return err
		}
		for _, r := range records {
			if stored[r.Seq] {
				continue // reported again, as the confirmation was lost
			}
			err := c.take(ctx, r)
			var why skipped
			if errors.As(err, &why) {
				c.logLater(slog.LevelWarn, "a record is skipped",
					"machine", machineID, "seq", r.Seq, "kind", r.Kind, "reason", string(why))
				continue
			}
			if err != nil {
				return err
			}
			stored[r.Seq] = true
		}
		return c.countAsHandled(ctx, machineID, before.LastSeq, records)
	})
}

// countAsHandled has the session remember the largest seq that it has been given,
// whether the records were stored or not. last is what it remembers so far. If
// numbers are missing in between, records are lost: this server or the machine has
// lost some of its data.
func (c *change) countAsHandled(ctx context.Context, machineID string, last int64, records []protocol.DurableRecord) error {
	for _, r := range records {
		seq := int64(r.Seq)
		if seq-1 > last {
			c.logLater(slog.LevelWarn, "there is a gap in the numbers of the records",
				"machine", machineID, "last", last, "next", seq)
		}
		last = max(last, seq)
	}
	if err := c.tx.SetLastSeq(ctx, dbgen.SetLastSeqParams{ID: c.sessionID, LastSeq: last}); err != nil {
		return fmt.Errorf("remember the last number of the records: %w", err)
	}
	return nil
}

// storedSeqs returns which of the records are stored already.
func (c *change) storedSeqs(ctx context.Context, records []protocol.DurableRecord) (map[int]bool, error) {
	seqs := make([]int64, len(records))
	for i, r := range records {
		seqs[i] = int64(r.Seq)
	}
	found, err := c.tx.ListStoredSeqs(ctx, dbgen.ListStoredSeqsParams{SessionID: c.sessionID, Seqs: seqs})
	if err != nil {
		return nil, fmt.Errorf("look for stored records: %w", err)
	}
	stored := make(map[int]bool, len(records))
	for _, seq := range found {
		stored[int(seq)] = true
	}
	return stored, nil
}

// take stores one record that a machine reports, with everything that follows from
// it. The error is skipped if it is left out.
func (c *change) take(ctx context.Context, r protocol.DurableRecord) error {
	if !ids.Valid(r.TurnID) {
		return skipped("its turn has an id that the server has not given out")
	}
	t, err := c.turn(ctx, r.TurnID)
	if err != nil {
		return err
	}
	if t == nil {
		if t, err = c.addTurn(ctx, r.TurnID); err != nil {
			return err
		}
	}
	if t.SessionID != c.sessionID {
		return skipped("its turn belongs to another session")
	}

	seq := int64(r.Seq)
	row := dbgen.CreateRecordParams{Seq: &seq, NativeID: r.NativeID, Kind: r.Kind, Body: r.Body, At: c.reportedTime(r.At)}
	switch r.Kind {
	case kindApprovalRequested:
		return c.requestApproval(ctx, t, row, r.CallKey)
	case kindApprovalResolved:
		return c.resolveApproval(ctx, t, row)
	case kindTurnEnd:
		return c.endTurn(ctx, t, row)
	default:
		_, err := c.addRecord(ctx, t, row)
		return err
	}
}

// reportedTime reads the time that a machine gives, which is only shown. The
// protocol allows days that do not exist; the time of the server stands for those.
func (c *change) reportedTime(text string) time.Time {
	at, err := time.Parse("2006-01-02T15:04:05.000Z", text)
	if err != nil {
		return c.now
	}
	return at
}

// Info stores the title and the options that a machine reports for a session, as
// far as they are new. It is never confirmed, so whatever cannot be stored is only
// logged. An error means that the database does not work.
func (s *Service) Info(ctx context.Context, machineID string, m *protocol.SessionInfo) error {
	err := s.write(ctx, machineID, m.SessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		if m.Title != nil {
			if err := c.reportTitle(ctx, *m.Title); err != nil {
				return err
			}
		}
		if m.Options != nil {
			return c.reportOptions(ctx, before, *m.Options)
		}
		return nil
	})
	if store.IsContentError(err) {
		slog.Error("the database refuses what a machine reports about a session",
			"machine", machineID, "session", m.SessionID, "error", logsafe.Error(err))
		return nil
	}
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("store what a machine reports about a session: %w", err)
	}
	return nil
}

// reportTitle takes the title from the agent, unless the user has chosen one.
func (c *change) reportTitle(ctx context.Context, title string) error {
	title = names.Fit(title)
	if title == "" {
		return nil
	}
	changed, err := c.tx.SetReportedTitle(ctx, dbgen.SetReportedTitleParams{ID: c.sessionID, Title: title})
	if err != nil {
		return fmt.Errorf("change the title of the session: %w", err)
	}
	c.session = c.session || changed > 0
	return nil
}

// reportOptions takes the options from the agent.
//
// While the agent does not have the session, and no turn is starting, a choice of the user
// is only stored, see changeOption. The machine cannot know it, so what it reports is
// older, and must not replace the choice: a mode that allows more could come back without
// anybody noticing. During the first turn the report is the newer one, such as that of the
// options that there are in place of one that the agent has refused.
func (c *change) reportOptions(ctx context.Context, before dbgen.Session, offered protocol.SessionOptions) error {
	if before.NativeSessionID == nil {
		active, err := c.activeTurn(ctx)
		if err != nil {
			return err
		}
		if active == nil {
			return c.storeOptions(ctx, offered, before.ChosenOptions)
		}
	}
	return c.setOptions(ctx, offered)
}

// setOptions stores what the agent offers now. What it has selected becomes the
// choice of the user, as changing one option can change others; an option that it
// does not have any more is not chosen either.
func (c *change) setOptions(ctx context.Context, offered protocol.SessionOptions) error {
	selected := func(option *protocol.OptionChoice) *string {
		if option == nil {
			return nil
		}
		return &option.Current
	}
	chosen, err := protocol.Marshal(protocol.ChosenOptions{
		Model: selected(offered.Model), Effort: selected(offered.Effort), Mode: selected(offered.Mode),
	})
	if err != nil {
		return err
	}
	return c.storeOptions(ctx, offered, chosen)
}

func (c *change) storeOptions(ctx context.Context, offered protocol.SessionOptions, chosen json.RawMessage) error {
	options, err := protocol.Marshal(offered)
	if err != nil {
		return err
	}
	changed, err := c.tx.SetSessionOptions(ctx, dbgen.SetSessionOptionsParams{ID: c.sessionID, Options: options, ChosenOptions: chosen})
	if err != nil {
		return fmt.Errorf("change the options of the session: %w", err)
	}
	c.session = c.session || changed > 0
	return nil
}
