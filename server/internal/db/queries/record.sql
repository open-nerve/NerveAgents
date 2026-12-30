-- Before the receipt table existed only the original record could prove
-- what was stored. Do not load an entire history to verify a repeated batch.
-- name: LegacyRecord :one
SELECT turn_id, kind, native_id, body, at FROM record
WHERE session_id = @session_id AND seq = @seq;

-- name: GetRecordByNativeID :one
SELECT turn_id, kind, native_id, body FROM record
WHERE session_id = @session_id AND md5(native_id) = md5(@native_id::text) AND native_id IS NOT NULL;

-- name: ListReceiptEvents :many
SELECT * FROM record_receipt
WHERE session_id = @session_id AND event_id = ANY(@events::text[]);

-- name: HasReceiptInRange :one
SELECT EXISTS (
   SELECT 1 FROM record_receipt
   WHERE record_receipt.session_id = @session_id AND record_receipt.seq > @lower_bound AND record_receipt.seq <= @upper_bound
   UNION ALL
   SELECT 1 FROM record
   WHERE record.session_id = @session_id AND record.seq > @lower_bound AND record.seq <= @upper_bound
);

-- Returns no row if the session has a record with this native_id already.
-- name: CreateRecord :one
INSERT INTO record (session_id, turn_id, seq, native_id, kind, body, body_size, at)
VALUES (@session_id, @turn_id, @seq, @native_id, @kind, @body, @body_size, @at)
ON CONFLICT (session_id, md5(native_id)) WHERE native_id IS NOT NULL DO NOTHING
RETURNING id;

-- Legacy timeline. Use the same allowlist before fetching bodies and before
-- either pagination limit. Updates, references and future kinds stay private.
-- name: ListTimelineRecords :many
SELECT r.id, r.turn_id, r.native_id, r.kind, r.body, r.at, a.status AS approval_status, a.option_id AS approval_option_id
FROM record r LEFT JOIN approval a ON a.record_id = r.id
WHERE r.id = ANY(@ids::bigint[]) AND r.kind IN ('user_message', 'agent_message', 'notice', 'approval_requested', 'turn_end') ORDER BY r.id;

-- The next two find those of the records nearest to a certain one that the timeline
-- shows, in the order of their distance from it, without their content.
--
-- The session is a range from itself to itself, and comes first in the order. So only
-- record_by_session has that order. With "session_id =" the primary key has it too, and
-- PostgreSQL takes it for a large session: if the records of that are old, it then goes
-- through all later ones of the other sessions first.
-- name: ListRecordSizesBefore :many
SELECT id, body_size FROM record
WHERE session_id >= @session_id AND session_id <= @session_id AND id < @id AND kind IN ('user_message', 'agent_message', 'notice', 'approval_requested', 'turn_end')
ORDER BY session_id DESC, id DESC LIMIT @max;

-- name: ListRecordSizesAfter :many
SELECT id, body_size FROM record
WHERE session_id >= @session_id AND session_id <= @session_id AND id > @id AND kind IN ('user_message', 'agent_message', 'notice', 'approval_requested', 'turn_end')
ORDER BY session_id, id LIMIT @max;

-- name: ListRecordReceipts :many
SELECT * FROM record_receipt
WHERE session_id = @session_id AND seq = ANY(@seqs::bigint[]) ORDER BY seq;

-- name: CreateRecordReceipt :exec
INSERT INTO record_receipt (session_id, seq, turn_id, kind, event_id, content_hash, rejection, gap_before, tracking_enabled, rejected_parent)
VALUES (@session_id, @seq, @turn_id, @kind, @event_id, @content_hash, @rejection, @gap_before, @tracking_enabled, @rejected_parent);

-- name: HasRestoredPrefix :one
SELECT EXISTS(SELECT 1 FROM record_receipt WHERE session_id = @session_id AND gap_before);

-- name: RejectedParent :one
SELECT EXISTS (
    SELECT 1 FROM record_receipt
    WHERE session_id = @session_id AND turn_id = @turn_id AND kind = @kind
        AND rejected_parent IS NOT NULL AND rejected_parent = @rejected_parent
);
