package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// Records only acknowledges committed outcomes, including the rejections in
// this batch even when the original acknowledgement was lost. An unverified
// position stalls this session. A storage failure requires a new connection.
func (s *Service) Records(ctx context.Context, machineID string, m *protocol.Records) (protocol.CenterToEdge, error) {
	if len(m.Records) == 0 {
		return nil, ErrRecordConflict
	}
	last := m.Records[len(m.Records)-1].Seq
	rejected, err := s.storeRecords(ctx, machineID, m, false)
	var refused *recordRefused
	if errors.As(err, &refused) {
		rejected, err = s.storeOneByOne(ctx, machineID, m)
	}
	if errors.Is(err, store.ErrNotFound) {
		return &protocol.SessionGone{Type: protocol.SessionGoneTypeSessionGone, SessionID: m.SessionID}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store the records of a session: %w", err)
	}
	return &protocol.RecordsAck{Type: protocol.RecordsAckTypeRecordsAck, SessionID: m.SessionID, AckedSeq: last, Rejected: rejected}, nil
}

// Only a data error while applying an ordinary record can enter this path.
// In particular neither constraints, receipt errors nor commit errors can.
type recordRefused struct{ error }

// The database rolled back the whole batch. Retry each member separately
// before recording a definitive rejection in a fresh transaction.
func (s *Service) storeOneByOne(ctx context.Context, machineID string, m *protocol.Records) ([]protocol.RecordRejection, error) {
	var rejected []protocol.RecordRejection
	part := *m
	for i, r := range m.Records {
		part.Records = m.Records[i : i+1]
		items, err := s.storeRecords(ctx, machineID, &part, false)
		var refused *recordRefused
		if errors.As(err, &refused) {
			slog.Error("the database refuses a record", "machine", machineID, "session", m.SessionID, "seq", r.Seq, "kind", r.Kind, "error", logsafe.Error(refused.error))
			items, err = s.storeRecords(ctx, machineID, &part, true)
		}
		if err != nil {
			return nil, err
		}
		rejected = append(rejected, items...)
		part.ConfirmedSeq = nil
	}
	return rejected, nil
}

func (s *Service) storeRecords(ctx context.Context, machineID string, m *protocol.Records, refused bool) ([]protocol.RecordRejection, error) {
	var rejected []protocol.RecordRejection
	var originalSeq int64
	err := s.write(ctx, machineID, m.SessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
		// Only pause sessions this machine actually owns. The connection
		// must never remember an arbitrary unverified session id.
		originalSeq = before.LastSeq
		previous := 0
		for _, r := range m.Records {
			if r.Seq <= previous {
				return ErrRecordConflict
			}
			previous = r.Seq
		}
		h, err := c.receipts(ctx, m.Records)
		if err != nil {
			return err
		}
		last, err := c.verifiedPrefix(ctx, before.LastSeq, m)
		if err != nil {
			return err
		}
		restored := last > before.LastSeq
		if restored {
			h.gapAt = m.Records[0].Seq
			h.afterGap = true
			c.logLater(slog.LevelWarn, "there is a gap in the numbers of the records", "machine", machineID, "last", before.LastSeq, "next", m.Records[0].Seq)
		}
		if !restored {
			// A single batch may have been split into separate transactions.
			// Consult the original receipt, never infer loss from a large sequence.
			for _, r := range m.Records {
				if int64(r.Seq) > last && (r.Kind == "tool_update" || r.Kind == "approval_link" || r.Kind == "tool_scope") {
					h.afterGap, err = c.tx.HasRestoredPrefix(ctx, c.sessionID)
					if err != nil {
						return fmt.Errorf("check for a restored prefix: %w", err)
					}
					break
				}
			}
		}
		for _, r := range m.Records {
			reason, err := c.applyPosition(ctx, h, last, r, refused)
			if err != nil {
				return err
			}
			if reason != "" {
				rejected = append(rejected, protocol.RecordRejection{Seq: r.Seq, Reason: reason})
			}
			last = max(last, int64(r.Seq))
		}
		if last == before.LastSeq {
			return nil
		}
		return c.tx.SetLastSeq(ctx, dbgen.SetLastSeqParams{ID: c.sessionID, LastSeq: last})
	})
	var missing *orphanScope
	if errors.As(err, &missing) {
		// Roll back the entire batch before recording the gap. An earlier row
		// in this very batch may have supplied the owner, so only do this after
		// applying positions in order and recheck the owner under the lock.
		err = s.write(ctx, machineID, m.SessionID, func(ctx context.Context, c *change, before dbgen.Session) error {
			if before.LastSeq != originalSeq {
				return ErrRecordConflict
			}
			t, e := c.turn(ctx, missing.turnID)
			if e != nil {
				return e
			}
			if missing.binding == nil {
				if t != nil {
					return ErrRecordConflict
				}
			} else {
				if t == nil || t.SessionID != c.sessionID || t.ToolMode == "legacy" {
					return ErrRecordConflict
				}
				known, err := c.tx.ScopeTurnKnown(ctx, *missing.binding)
				if err != nil {
					return fmt.Errorf("recheck the missing binding: %w", err)
				}
				if known {
					return ErrRecordConflict
				}
			}
			return c.markGap(ctx, missing.turnID)
		})
		if err != nil {
			return nil, err
		}
		return nil, ErrRecordConflict
	}
	return rejected, err
}

type orphanScope struct {
	turnID  string
	binding *dbgen.ScopeTurnKnownParams
}

func (*orphanScope) Error() string { return "the owner or binding of a scope was lost" }

// Verify both identities. A known event at a new position has the same
// outcome but does not apply the business change a second time.
func (c *change) applyPosition(ctx context.Context, h receipts, last int64, r protocol.DurableRecord, refused bool) (protocol.RecordRejectionReason, error) {
	restored := r.Seq == h.gapAt
	seq := int64(r.Seq)
	if seq > last+1 || !ids.Valid(r.TurnID) {
		return "", ErrRecordConflict
	}
	hash, err := fingerprint(r)
	if err != nil {
		return "", err
	}
	if found, ok := h.bySeq[seq]; ok {
		if seq > last || !matchesReceipt(found, r, hash) {
			return "", ErrRecordConflict
		}
		return rejectionOf(found), nil
	}
	if seq <= last {
		if err := c.verifyLegacy(ctx, r, hash); err != nil {
			return "", err
		}
		return "", c.saveReceipt(ctx, h, r, hash, "")
	}
	t, err := c.turn(ctx, r.TurnID)
	if err != nil {
		return "", err
	}
	if t != nil && t.SessionID != c.sessionID {
		return "", ErrRecordConflict
	}
	if r.EventID != nil {
		if found, ok := h.byEvent[*r.EventID]; ok {
			if !matchesReceipt(found, r, hash) {
				return "", ErrRecordConflict
			}
			if restored {
				if err := c.markGap(ctx, r.TurnID); err != nil {
					return "", err
				}
			}
			return rejectionOf(found), c.saveReceipt(ctx, h, r, hash, rejectionOf(found))
		}
	}
	if h.afterGap && r.Kind == "tool_scope" && (t == nil || (t.ToolMode == "legacy" && t.ToolIncomplete)) {
		return "", &orphanScope{turnID: r.TurnID}
	}
	// Only the position just after the missing prefix gets a general
	// notice. Later orphaned corrections each get their own rejection.
	orphan := h.afterGap && (r.Kind == "tool_update" || r.Kind == "approval_link") && (t == nil || (t.ToolMode == "legacy" && t.ToolIncomplete))
	reason, err := c.deliver(ctx, t, r, refused, restored || orphan)
	if err != nil {
		return "", err
	}
	if restored || reason != "" {
		if err := c.markGap(ctx, r.TurnID); err != nil {
			return "", err
		}
	}
	return reason, c.saveReceipt(ctx, h, r, hash, reason)
}

func (c *change) deliver(ctx context.Context, t *turn, r protocol.DurableRecord, refused, restored bool) (protocol.RecordRejectionReason, error) {
	// Binding and terminal events must remain queued on any failure.
	critical := r.Kind == kindTurnEnd || r.Kind == "tool_tracking" || r.Kind == "tool_scope"
	if !refused {
		if r.EventID != nil && !critical && tooLarge(r) {
			return protocol.RecordRejectionReasonRecordTooLarge, nil
		}
		err := c.take(ctx, t, r, restored)
		if err == nil {
			return "", nil
		}
		if critical {
			return "", err
		}
		var pg *pgconn.PgError
		if errors.As(err, &pg) {
			switch pg.Code {
			case "22000", "22001", "22021", "22P05":
				return "", &recordRefused{err}
			}
		}
		var why skipped
		if !errors.As(err, &why) {
			return "", err
		}
	}
	if r.Kind == kindApprovalRequested {
		return protocol.RecordRejectionReasonApprovalUnavailable, nil
	}
	return protocol.RecordRejectionReasonInvalidRecord, nil
}

// The sender budgets the encoded text string or, for other records, the
// encoded body. Go additionally escapes both Unicode line separators. Skip
// escaped backslashes so a literal "\u2028" keeps its full encoded length.
func tooLarge(r protocol.DurableRecord) bool {
	const limit = 1 << 20
	data := r.Body
	if len(data) <= limit {
		return false
	}
	if r.Kind == "agent_message" {
		var body struct {
			Text json.RawMessage `json:"text"`
		}
		if json.Unmarshal(data, &body) != nil {
			return true
		}
		data = body.Text
	}
	n := len(data)
	for n > limit {
		i := bytes.IndexByte(data, '\\')
		if i < 0 || i+1 >= len(data) {
			break
		}
		data = data[i+1:]
		if bytes.HasPrefix(data, []byte("u2028")) || bytes.HasPrefix(data, []byte("u2029")) {
			n -= 3
		}
		data = data[1:]
	}
	return n > limit
}

// An update cannot start a turn. Only evidence of an already acknowledged
// missing prefix permits us to leave a gap instead of waiting for the parent.
func (c *change) take(ctx context.Context, t *turn, r protocol.DurableRecord, restored bool) error {
	if err := c.restoreTracking(ctx, t, r, restored); err != nil {
		return err
	}
	seq := int64(r.Seq)
	row := dbgen.CreateRecordParams{Seq: &seq, NativeID: r.NativeID, Kind: r.Kind, Body: r.Body, At: c.reportedTime(r.At)}
	switch r.Kind {
	case kindApprovalResolved:
		return c.resolveApproval(ctx, t, row, r.EventID, restored)
	case "tool_tracking":
		return c.applyTracking(ctx, t, r, restored)
	case "tool_update", "tool_scope", "approval_link":
		if t == nil {
			if restored && r.Kind != "tool_scope" {
				return skipped("the original turn was lost")
			}
			return ErrRecordConflict
		}
		return c.applyToolRecord(ctx, t, r, restored)
	case "tool_call", kindApprovalRequested, kindTurnEnd, kindNotice, "agent_message":
	default:
		return ErrRecordConflict
	}
	if t == nil {
		var err error
		if r.Kind == "tool_call" {
			if restored {
				return skipped("the original turn was lost")
			}
			return ErrRecordConflict
		}
		if t, err = c.addTurn(ctx, r.TurnID); err != nil {
			return err
		}
	}
	switch r.Kind {
	case "tool_call":
		return c.applyToolRecord(ctx, t, r, restored)
	case kindApprovalRequested:
		return c.requestApproval(ctx, t, row, r.CallKey)
	case kindTurnEnd:
		if t.hasEnd {
			return nil
		}
		return c.endTurn(ctx, t, row)
	default:
		_, err := c.addRecord(ctx, t, row)
		var why skipped
		if errors.As(err, &why) && r.Kind == "agent_message" {
			return c.sameMessage(ctx, r)
		}
		return err
	}
}

// Use a server-authored notice, never the rejected payload. A correction
// whose owner disappeared must not leave a phantom turn in progress.
func (c *change) markGap(ctx context.Context, id string) error {
	return c.markIncomplete(ctx, id, true)
}

// Tool evidence can be ambiguous even when the machine is healthy. The driver
// reports actual storage failures separately with the original notice code.
func (c *change) markIncomplete(ctx context.Context, id string, storageNotice bool) error {
	t, err := c.turn(ctx, id)
	if err != nil {
		return err
	}
	if t == nil {
		if t, err = c.createTurn(ctx, id, protocol.TurnStatusInterrupted); err != nil {
			return err
		}
	}
	if t.ToolIncomplete {
		return nil
	}
	n, err := c.tx.MarkTurnIncomplete(ctx, dbgen.MarkTurnIncompleteParams{SessionID: c.sessionID, TurnID: id})
	if err != nil {
		return fmt.Errorf("mark a gap in a turn: %w", err)
	}
	if n != 1 {
		return ErrRecordConflict
	}
	t.ToolIncomplete, t.coverage = true, true
	// Late delivery evidence changes the coverage of the original turn.
	// The legacy timeline must still end with turn_end.
	if t.hasEnd || !storageNotice {
		return nil
	}
	row, err := c.written(kindNotice, protocol.NoticeBody{Code: protocol.ErrorCodeStorageError, Message: "Some records are missing from this session."})
	if err != nil {
		return err
	}
	_, err = c.addRecord(ctx, t, row)
	return err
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
