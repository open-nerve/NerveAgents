-- The caller holds the session lock and uses the same revision for all
-- visible changes in this transaction.
-- name: NextRevision :one
UPDATE session SET revision = revision + 1
WHERE id = @session_id AND removed_at IS NULL RETURNING revision;

-- name: GetToolCall :one
SELECT * FROM tool_call WHERE session_id = @session_id AND call_key = @call_key;

-- name: GetToolSegment :one
SELECT * FROM tool_segment WHERE session_id = @session_id AND segment_id = @segment_id;

-- name: MarkTurnIncomplete :execrows
UPDATE turn SET tool_incomplete = true
WHERE session_id = @session_id AND id = @turn_id AND NOT tool_incomplete;

-- Member changes advance their segment even when the totals have not
-- changed. A changed member retains its original record number.
-- name: StampTimeline :exec
WITH changed_calls AS (
    UPDATE tool_call SET revision = @revision
    WHERE session_id = @session_id AND record_id = ANY(@calls::bigint[])
    RETURNING record_id, segment_id
), changed_cards AS (
    UPDATE approval SET revision = @revision
    WHERE session_id = @session_id AND record_id = ANY(@cards::bigint[])
    RETURNING record_id, segment_id
), changed_segments AS (
    UPDATE tool_segment SET revision = @revision
    WHERE session_id = @session_id AND segment_id IN (
        SELECT unnest(@closed::bigint[]) UNION ALL
        SELECT segment_id FROM changed_calls UNION ALL
        SELECT segment_id FROM changed_cards
    )
), changed_turns AS (
    UPDATE turn SET revision = @revision
    WHERE session_id = @session_id AND id = ANY(@turns::text[])
)
UPDATE record SET revision = @revision
WHERE record.session_id = @session_id AND record.id IN (
    SELECT unnest(@records::bigint[]) UNION ALL
    SELECT record_id FROM changed_calls UNION ALL
    SELECT record_id FROM changed_cards
);

-- name: ActiveSegment :one
SELECT segment_id FROM tool_segment WHERE turn_id = @turn_id AND closed_at_record_id IS NULL;

-- name: StartSegment :exec
INSERT INTO tool_segment (segment_id, session_id, turn_id, after_record_id)
VALUES (@segment_id, @session_id, @turn_id,
    (SELECT max(id) FROM record WHERE turn_id = @turn_id AND kind = 'agent_message'));

-- name: CloseSegment :many
UPDATE tool_segment SET closed_at_record_id = @record_id::bigint
WHERE turn_id = @turn_id AND closed_at_record_id IS NULL RETURNING segment_id;

-- name: AddToSegment :execrows
UPDATE tool_segment SET
    calls = calls + @calls::int, pending = pending + @pending::int, running = running + @running::int,
    failed = failed + @failed::int, cancelled = cancelled + @cancelled::int, unknown = unknown + @unknown::int,
    approvals = approvals + @approvals::int, awaiting = awaiting + @awaiting::int,
    approved = approved + @approved::int, rejected = rejected + @rejected::int, expired = expired + @expired::int
WHERE session_id = @session_id AND segment_id = @segment_id;

-- name: StoreToolCall :execrows
INSERT INTO tool_call (record_id, session_id, turn_id, segment_id, call_key, action, status, path, file_count,
    runtime, history, driver, format, binding_version, scope_id, ref_state, thread_id, native_turn_id, item_id, item_type, last_seq, revision)
VALUES (@record_id, @session_id, @turn_id, @segment_id, @call_key, @action, @status, @path, @file_count, @runtime, @history,
    @driver, @format, @binding_version, @scope_id, @ref_state, @thread_id, @native_turn_id, @item_id, @item_type, @last_seq, @revision)
ON CONFLICT (call_key) DO UPDATE SET
    action = EXCLUDED.action, status = EXCLUDED.status, path = EXCLUDED.path, file_count = EXCLUDED.file_count,
    runtime = EXCLUDED.runtime, history = EXCLUDED.history, driver = EXCLUDED.driver, format = EXCLUDED.format,
    binding_version = EXCLUDED.binding_version, scope_id = EXCLUDED.scope_id, ref_state = EXCLUDED.ref_state,
    thread_id = EXCLUDED.thread_id, native_turn_id = EXCLUDED.native_turn_id,
    item_id = EXCLUDED.item_id, item_type = EXCLUDED.item_type, last_seq = EXCLUDED.last_seq
WHERE tool_call.record_id = EXCLUDED.record_id AND tool_call.last_seq < EXCLUDED.last_seq;

-- name: EndOpenCalls :many
UPDATE tool_call SET status = 'unknown'
WHERE turn_id = @turn_id AND session_id = @session_id AND status IN ('pending','running')
RETURNING record_id, segment_id, old.status AS previous;

-- A turn may use several native turns. Its thread can come from the
-- result of its own prompt or from the observed scopes of the driver.
-- name: TurnThread :one
SELECT COALESCE((
    SELECT c.result->>'nativeSessionId' FROM command c
    WHERE c.session_id = @session_id::text AND c.kind = 'prompt' AND c.status = 'done'
        AND c.params->>'turnId' = @turn_id::text
), (
    SELECT s.thread_id FROM tool_scope s WHERE s.session_id = @session_id::text
        AND s.turn_id = @turn_id::text AND s.thread_id IS NOT NULL LIMIT 1
), '')::text AS thread;

-- name: AddScope :one
INSERT INTO tool_scope (session_id, turn_id, scope_id, thread_id)
VALUES (@session_id, @turn_id, @scope_id, @thread_id)
ON CONFLICT (session_id, turn_id, scope_id) DO UPDATE
SET thread_id = COALESCE(tool_scope.thread_id, EXCLUDED.thread_id)
RETURNING thread_id;

-- name: BindScopes :exec
UPDATE tool_scope SET thread_id = @thread_id::text
WHERE session_id = @session_id AND turn_id = @turn_id AND thread_id IS NULL;

-- name: AddScopeTurns :exec
INSERT INTO tool_scope_turn (session_id, turn_id, scope_id, thread_id, native_turn_id)
SELECT @session_id, @turn_id, @scope_id, @thread_id, unnest(@turn_ids::text[])
ON CONFLICT DO NOTHING;

-- name: ScopeTurnKnown :one
SELECT EXISTS (SELECT 1 FROM tool_scope_turn
WHERE session_id = @session_id AND turn_id = @turn_id AND scope_id = @scope_id
    AND thread_id = @thread_id AND native_turn_id = @native_turn_id);

-- A third call can arrive after the first two were already invalidated.
-- name: OtherClaimants :many
SELECT record_id, ref_state FROM tool_call
WHERE session_id = @session_id AND record_id <> @record_id
    AND thread_id = @thread_id AND native_turn_id = @native_turn_id AND item_id = @item_id;

-- name: RevokeToolRefs :many
UPDATE tool_call SET ref_state = 'conflict', binding_version = LEAST(binding_version + 1, 9007199254740991)
WHERE session_id = @session_id AND record_id = ANY(@ids::bigint[]) AND ref_state <> 'conflict'
RETURNING record_id;

-- name: OtherThreadCalls :many
SELECT record_id FROM tool_call
WHERE session_id = @session_id AND turn_id = @turn_id AND ref_state <> 'conflict'
    AND thread_id IS NOT NULL AND thread_id <> @thread_id::text;

-- A recovered suffix can start with a different turn. Compare the gap
-- position with this turn's original prompt or an earlier tracking marker,
-- not with the identity of the first record that survived the restore.
-- name: GapAfterTracking :one
SELECT EXISTS (
    SELECT 1 FROM record_receipt gap
    WHERE gap.session_id = @session_id::text AND gap.gap_before AND gap.seq > COALESCE(
        (SELECT min(marker.seq) FROM record_receipt marker
         WHERE marker.session_id = gap.session_id AND marker.turn_id = @turn_id::text
             AND marker.tracking_enabled),
        (SELECT (c.params->>'lastSeq')::bigint + 1 FROM command c
         WHERE c.session_id = gap.session_id AND c.kind = 'prompt'
             AND c.params->>'turnId' = @turn_id::text AND c.params->>'trackTools' = 'true')
    )
);

-- An older unrelated restore cannot explain the loss of a newer command.
-- name: GapAfterApproval :one
SELECT EXISTS (
    SELECT 1 FROM record r JOIN record_receipt gap ON gap.session_id = r.session_id
    WHERE r.id = @record_id AND r.session_id = @session_id AND r.kind = 'approval_requested'
        AND gap.gap_before AND gap.seq > r.seq
);
