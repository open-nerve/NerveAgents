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
