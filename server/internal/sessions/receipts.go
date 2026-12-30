package sessions

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// ErrRecordConflict stops the session, not its neighbours on this connection.
// An unproven position must never turn into an acknowledgement or a rejection.
var ErrRecordConflict = errors.New("cannot verify the sequence or identity of a session record")

// The sequence can be different when the same event is recovered at another
// position. It has its own column. Include all identity fields and the original
// reported time in the fingerprint, even when the stored body is only a key.
// Both the incoming and the pre-upgrade jsonb body must have the same key order.
func fingerprint(r protocol.DurableRecord) ([]byte, error) {
	var body any
	dec := json.NewDecoder(bytes.NewReader(r.Body))
	dec.UseNumber()
	if err := dec.Decode(&body); err != nil {
		return nil, ErrRecordConflict
	}
	b, err := protocol.Marshal(body)
	if err != nil {
		return nil, err
	}
	r.Seq = 0
	r.Body = b
	raw, err := protocol.Marshal(r)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(raw)
	return sum[:], nil
}

type receipts struct {
	gapAt    int
	afterGap bool
	bySeq    map[int64]dbgen.RecordReceipt
	byEvent  map[string]dbgen.RecordReceipt
}

func (c *change) receipts(ctx context.Context, batch []protocol.DurableRecord) (receipts, error) {
	result := receipts{bySeq: make(map[int64]dbgen.RecordReceipt), byEvent: make(map[string]dbgen.RecordReceipt)}
	seqs := make([]int64, 0, len(batch))
	var events []string
	for _, r := range batch {
		seqs = append(seqs, int64(r.Seq))
		if r.EventID != nil {
			events = append(events, *r.EventID)
		}
	}
	rows, err := c.tx.ListRecordReceipts(ctx, dbgen.ListRecordReceiptsParams{SessionID: c.sessionID, Seqs: seqs})
	if err != nil {
		return result, fmt.Errorf("look up delivery positions: %w", err)
	}
	for _, row := range rows {
		result.bySeq[row.Seq] = row
	}
	if len(events) > 0 {
		rows, err = c.tx.ListReceiptEvents(ctx, dbgen.ListReceiptEventsParams{SessionID: c.sessionID, Events: events})
		if err != nil {
			return result, fmt.Errorf("look up repeated events: %w", err)
		}
		for _, row := range rows {
			result.byEvent[*row.EventID] = row
		}
	}
	return result, nil
}

func matchesReceipt(row dbgen.RecordReceipt, r protocol.DurableRecord, hash []byte) bool {
	if row.EventID != nil && (r.EventID == nil || *row.EventID != *r.EventID) {
		return false
	}
	return row.TurnID == r.TurnID && row.Kind == r.Kind && bytes.Equal(row.ContentHash, hash)
}

// When an event has two positions, only the first one occupies the unique
// event_id. Both receipts include it in content_hash and retain the outcome.
func (c *change) saveReceipt(ctx context.Context, h receipts, r protocol.DurableRecord, hash []byte, reason protocol.RecordRejectionReason) error {
	row := dbgen.CreateRecordReceiptParams{SessionID: c.sessionID, Seq: int64(r.Seq), TurnID: r.TurnID, Kind: r.Kind, EventID: r.EventID, ContentHash: hash, GapBefore: r.Seq == h.gapAt}
	if reason != "" {
		value := string(reason)
		row.Rejection = &value
		row.RejectedParent = rejectedParent(r)
	}
	if r.EventID != nil {
		if _, exists := h.byEvent[*r.EventID]; exists {
			row.EventID = nil
		} else {
			if r.Kind == "tool_tracking" {
				var body protocol.ToolTrackingBody
				if json.Unmarshal(r.Body, &body) != nil {
					return ErrRecordConflict
				}
				row.TrackingEnabled = body.Mode == "enabled"
			}
			h.byEvent[*r.EventID] = dbgen.RecordReceipt(row)
		}
	}
	if err := c.tx.CreateRecordReceipt(ctx, row); err != nil {
		return fmt.Errorf("remember a record outcome: %w", err)
	}
	return nil
}

// A refused start may be followed by updates in the same batch or
// after reconnect. Retain just a fixed-size digest of its parent key,
// never a copy of a potentially large approval id or record body.
func rejectedParent(r protocol.DurableRecord) []byte {
	if r.Kind != "tool_call" && r.Kind != kindApprovalRequested {
		return nil
	}
	var body struct {
		Key  string `json:"callKey"`
		Card string `json:"approvalId"`
	}
	if json.Unmarshal(r.Body, &body) != nil {
		return nil
	}
	key := body.Key
	if r.Kind == kindApprovalRequested {
		key = body.Card
	}
	if key == "" {
		return nil
	}
	digest := sha256.Sum256([]byte(key))
	return digest[:]
}

func rejectionOf(receipt dbgen.RecordReceipt) protocol.RecordRejectionReason {
	if receipt.Rejection != nil {
		return protocol.RecordRejectionReason(*receipt.Rejection)
	}
	return ""
}

func (c *change) verifyLegacy(ctx context.Context, r protocol.DurableRecord, hash []byte) error {
	if r.EventID != nil || r.CallKey != nil {
		return ErrRecordConflict
	}
	seq := int64(r.Seq)
	row, err := c.tx.LegacyRecord(ctx, dbgen.LegacyRecordParams{SessionID: c.sessionID, Seq: &seq})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrRecordConflict
	}
	if err != nil {
		return fmt.Errorf("verify a pre-upgrade record: %w", err)
	}
	previous, err := fingerprint(protocol.DurableRecord{
		TurnID: row.TurnID, Kind: row.Kind, NativeID: row.NativeID, At: protocol.FormatTime(row.At), Body: row.Body,
	})
	if err != nil {
		return err
	}
	if !bytes.Equal(previous, hash) {
		return ErrRecordConflict
	}
	return nil
}

// A repeated native id can come from recovery of the last written message.
// The index is only a lookup aid. Check the full id, owner and text as well.
func (c *change) sameMessage(ctx context.Context, r protocol.DurableRecord) error {
	if r.NativeID == nil {
		return ErrRecordConflict
	}
	row, err := c.tx.GetRecordByNativeID(ctx, dbgen.GetRecordByNativeIDParams{SessionID: c.sessionID, NativeID: *r.NativeID})
	if err != nil {
		return fmt.Errorf("verify a repeated message: %w", err)
	}
	if row.TurnID != r.TurnID || row.Kind != r.Kind || row.NativeID == nil || *row.NativeID != *r.NativeID {
		return ErrRecordConflict
	}
	var before, after protocol.AgentMessageBody
	if json.Unmarshal(r.Body, &after) != nil || json.Unmarshal(row.Body, &before) != nil || before.Text != after.Text {
		return ErrRecordConflict
	}
	return nil
}

// A restored backup may have lost the part of the prefix already cleared by
// the sender. Only the explicit, persisted watermark can bridge that gap. Do
// not trust the next file position and never iterate over the claimed range.
func (c *change) verifiedPrefix(ctx context.Context, last int64, m *protocol.Records) (int64, error) {
	if m.ConfirmedSeq == nil {
		return last, nil
	}
	prefix := int64(*m.ConfirmedSeq)
	if prefix <= 0 || prefix != int64(m.Records[0].Seq)-1 {
		return 0, ErrRecordConflict
	}
	if prefix <= last {
		return last, nil
	}
	overlap, err := c.tx.HasReceiptInRange(ctx, dbgen.HasReceiptInRangeParams{SessionID: c.sessionID, LowerBound: last, UpperBound: prefix})
	if err != nil {
		return 0, fmt.Errorf("check the missing range: %w", err)
	}
	if overlap {
		return 0, ErrRecordConflict
	}
	return prefix, nil
}

// An approval id is stable on recovery. A reused id with another question
// must never be mistaken for an answerable copy of the first one.
func (c *change) sameRequest(ctx context.Context, a dbgen.Approval, turnID string, body protocol.ApprovalRequestedBody, callKey *string) error {
	if a.TurnID != turnID || a.ApprovalID != body.ApprovalID {
		return ErrRecordConflict
	}
	if callKey != nil && (a.CallKey == nil || *a.CallKey != *callKey) && (a.PendingCallKey == nil || *a.PendingCallKey != *callKey) {
		return ErrRecordConflict
	}
	rows, err := c.tx.ListTimelineRecords(ctx, []int64{a.RecordID})
	if err != nil {
		return fmt.Errorf("verify a repeated approval: %w", err)
	}
	var old protocol.ApprovalRequestedBody
	if len(rows) != 1 || json.Unmarshal(rows[0].Body, &old) != nil || !reflect.DeepEqual(old, body) {
		return ErrRecordConflict
	}
	return nil
}
