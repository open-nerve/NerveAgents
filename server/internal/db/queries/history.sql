-- No bodies or private references in the index scan. Each side is limited
-- independently so we can start at the exact target even in a long segment.
-- name: HistoryWindow :many
WITH visible AS NOT MATERIALIZED (
    SELECT id, kind, turn_id, revision FROM record
    WHERE @list::text = 'main' AND session_id = @owner::text
      AND kind IN ('user_message','agent_message','notice','turn_end')
    UNION ALL
    SELECT record_id, 'approval', turn_id, revision FROM approval
    WHERE @list::text = 'main' AND session_id = @owner::text AND segment_id IS NULL
    UNION ALL
    SELECT segment_id, 'segment', turn_id, revision FROM tool_segment
    WHERE @list::text = 'main' AND session_id = @owner::text
    UNION ALL
    SELECT record_id, 'tool_call', turn_id, revision FROM tool_call
    WHERE @list::text = 'members' AND session_id = @owner::text AND segment_id = @segment::bigint
    UNION ALL
    SELECT record_id, 'approval', turn_id, revision FROM approval
    WHERE @list::text = 'members' AND session_id = @owner::text AND segment_id = @segment::bigint
    UNION ALL
    SELECT record_id, 'approval', turn_id, revision FROM approval
    WHERE @list::text = 'pending' AND session_id = @owner::text AND status = 'pending'
), chosen AS (
    (SELECT * FROM visible WHERE id <= @pivot::bigint ORDER BY id DESC LIMIT @back::bigint)
    UNION ALL
    (SELECT * FROM visible WHERE id > @pivot::bigint ORDER BY id LIMIT @ahead::bigint)
)
SELECT id, kind, turn_id, revision FROM chosen ORDER BY id;

-- Use the same stable ordering in every database locale. Only turns need
-- the textual discriminator. The turn of a record is NOT part of its cursor.
-- name: HistoryChanges :many
WITH visible AS (
    SELECT id, kind, turn_id, revision FROM record
    WHERE session_id = @owner::text AND kind IN ('user_message','agent_message','notice','turn_end')
    UNION ALL
    SELECT record_id, 'approval', turn_id, revision FROM approval
    WHERE session_id = @owner::text AND segment_id IS NULL
    UNION ALL
    SELECT segment_id, 'segment', turn_id, revision FROM tool_segment WHERE session_id = @owner::text
    UNION ALL
    SELECT 0::bigint, 'turn', id, revision FROM turn WHERE session_id = @owner::text
)
SELECT id, kind, turn_id, revision FROM visible
WHERE revision > @since::bigint AND revision <= @until::bigint
    AND (revision,kind COLLATE "C",id,(CASE WHEN id = 0 THEN turn_id ELSE '' END) COLLATE "C")
        > (@at_revision::bigint,@at_kind::text,@at_id::bigint,@at_turn::text)
ORDER BY revision, kind COLLATE "C", id, turn_id COLLATE "C" LIMIT @max_rows::bigint;

-- Bound the set of bodies read at once. These estimates are NOT the page
-- budget, which also counts the wire representation including wrappers.
-- name: HistorySizes :many
SELECT r.id, (r.body_size::bigint + COALESCE(octet_length(r.native_id),0) +
    COALESCE(octet_length(a.option_id),0) + COALESCE((
        SELECT sum(octet_length(card.approval_id) + 80)
        FROM approval card WHERE card.call_key=t.call_key
    ),0))::bigint AS bytes
FROM record r
LEFT JOIN approval a ON a.record_id=r.id
LEFT JOIN tool_call t ON t.record_id=r.id
WHERE r.session_id=@session_id AND r.id=ANY(@ids::bigint[]);

-- name: HistoryRecords :many
SELECT r.id, r.kind, r.turn_id, r.at, r.native_id, r.body, r.revision,
    a.status AS approval_status, a.option_id AS approval_option_id, a.answer_command_id,
    a.segment_id, a.call_key, t.record_id AS call_record_id, t.segment_id AS call_segment_id
FROM record r
LEFT JOIN approval a ON a.record_id=r.id
LEFT JOIN tool_call t ON t.call_key=a.call_key
WHERE r.session_id=@session_id AND r.id=ANY(@ids::bigint[])
    AND r.kind IN ('user_message','agent_message','notice','turn_end','approval_requested');

-- Choose the last pre-end card FIRST. A prior rejection is not the reason
-- for cancellation if it was followed by an approval or an expired card.
-- name: HistoryTurns :many
SELECT t.id, t.revision, t.status, t.tool_mode, t.tool_incomplete,
    EXISTS (SELECT 1 FROM command c WHERE c.session_id=t.session_id AND c.kind='prompt'
        AND c.finished_at IS NULL AND c.params->>'turnId'=t.id) AS waiting,
    COALESCE((SELECT max(m.id) FROM record m WHERE m.turn_id=t.id
        AND m.kind='agent_message' AND m.id<e.id AND t.status='completed'),0)::bigint AS final_id,
    COALESCE((
        SELECT card.approval_id FROM (
            SELECT a.record_id,a.approval_id,a.status,a.option_id FROM approval a
            WHERE a.turn_id=t.id AND a.record_id<e.id AND t.status='cancelled'
            ORDER BY a.record_id DESC LIMIT 1
        ) card JOIN record r ON r.id=card.record_id
        WHERE card.status='answered' AND (
            SELECT count(*)=1 AND bool_and(opt->>'kind' IN ('reject_once','reject_always'))
            FROM jsonb_array_elements(r.body->'options') opt WHERE opt->>'optionId'=card.option_id
        )
    ),'')::text AS rejected_id
FROM turn t LEFT JOIN record e ON e.turn_id=t.id AND e.kind='turn_end'
WHERE t.session_id=@session_id AND t.id=ANY(@turn_ids::text[]);

-- Also return the segment spanning an independent notice at the start of
-- a window. No fetch of its hidden members. Their last id comes from the
-- ordered membership indexes.
-- name: HistorySegments :many
SELECT sqlc.embed(s), r.at,
    GREATEST(s.segment_id,
        (SELECT max(c.record_id) FROM tool_call c WHERE c.segment_id=s.segment_id),
        (SELECT max(a.record_id) FROM approval a WHERE a.segment_id=s.segment_id)
    )::bigint AS last_id
FROM tool_segment s JOIN record r ON r.id=s.segment_id
WHERE s.session_id=@session_id AND (s.segment_id=ANY(@ids::bigint[]) OR (
    s.turn_id=ANY(@overlap::text[]) AND s.segment_id<@upper_id::bigint
    AND (s.closed_at_record_id IS NULL OR s.closed_at_record_id>@lower_id::bigint)
))
ORDER BY s.segment_id;

-- Only the public summary (including the optional first-report hint in
-- the tool record) and binding state. Never project native identifiers.
-- name: HistoryTools :many
SELECT t.record_id,t.turn_id,t.segment_id,t.revision,r.at,r.body,t.call_key,
    t.action,t.status,t.path,t.file_count,t.runtime,t.history,t.ref_state,t.item_type,t.format
FROM tool_call t JOIN record r ON r.id=t.record_id AND r.kind='tool_call'
WHERE t.session_id=@session_id AND t.record_id=ANY(@ids::bigint[]);

-- name: HistoryLocations :many
WITH links AS (
    SELECT t.record_id AS tool_id,a.record_id,
        count(*) OVER (PARTITION BY t.record_id) AS total,
        row_number() OVER loc AS ordinal,
        sum(octet_length(a.approval_id) + 40) OVER loc AS bytes
    FROM tool_call t JOIN approval a ON a.call_key=t.call_key
    WHERE t.session_id=@session_id AND t.record_id=ANY(@ids::bigint[])
    WINDOW loc AS (PARTITION BY t.record_id ORDER BY a.record_id)
)
SELECT l.tool_id,a.record_id,a.approval_id,a.segment_id,l.total::bigint AS total
FROM links l JOIN approval a ON a.record_id=l.record_id
WHERE l.ordinal=1 OR (l.ordinal<=@max_links::bigint AND l.bytes<=@max_bytes::bigint)
ORDER BY a.record_id;

-- A change can move beyond the upper bound. Its identity must still
-- belong to this session, and its version must not have gone backwards.
-- name: HistoryHasCursor :one
SELECT EXISTS (
    SELECT 1 FROM record r WHERE r.session_id=@owner::text AND r.id=@at_id::bigint
        AND r.kind=@at_kind::text AND r.kind IN ('user_message','agent_message','notice','turn_end')
        AND r.revision>=@at_revision::bigint
    UNION ALL
    SELECT 1 FROM tool_segment s WHERE s.session_id=@owner::text AND @at_kind::text='segment'
        AND s.segment_id=@at_id::bigint AND s.revision>=@at_revision::bigint
    UNION ALL
    SELECT 1 FROM approval a WHERE a.session_id=@owner::text AND @at_kind::text='approval'
        AND a.record_id=@at_id::bigint AND a.segment_id IS NULL AND a.revision>=@at_revision::bigint
    UNION ALL
    SELECT 1 FROM turn t WHERE t.session_id=@owner::text AND @at_kind::text='turn'
        AND t.id=@at_turn::text AND t.revision>=@at_revision::bigint
);

-- A pending list can lose its cursor between pages if another page
-- answers. It remains a valid position while the original card exists.
-- name: HistoryHadCard :one
SELECT EXISTS (SELECT 1 FROM approval WHERE session_id=@session_id AND record_id=@record_id);
