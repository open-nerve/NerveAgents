-- name: GetApproval :one
SELECT * FROM approval WHERE session_id = @session_id AND md5(approval_id) = md5(@approval_id::text);

-- name: ListApprovals :many
SELECT * FROM approval WHERE record_id = ANY(@record_ids::bigint[]) ORDER BY record_id;

-- name: CreateApproval :exec
INSERT INTO approval (record_id, session_id, turn_id, approval_id, status, resolved_at, segment_id, pending_call_key)
VALUES (@record_id, @session_id, @turn_id, @approval_id, @status, @resolved_at, sqlc.narg(segment_id), sqlc.narg(pending_call_key));

-- name: ResolveApproval :execrows
UPDATE approval SET status = @status, option_id = @option_id, resolved_at = @now::timestamptz, answer_command_id = NULL
WHERE record_id = @record_id AND status = 'pending' AND answer_command_id IS NOT DISTINCT FROM sqlc.narg(expected)::text;

-- name: HasPendingApprovals :one
SELECT EXISTS (SELECT 1 FROM approval WHERE turn_id = @turn_id AND status = 'pending');

-- name: ExpireApprovals :many
UPDATE approval SET status = 'expired', answer_command_id = NULL, resolved_at = @now::timestamptz
WHERE turn_id = @turn_id AND status = 'pending' RETURNING record_id, segment_id;

-- Has the command answer the approval. Returns no row if it is not pending, or another
-- command is answering it.
-- name: OccupyApproval :one
UPDATE approval SET answer_command_id = @command_id::text
WHERE session_id = @session_id AND md5(approval_id) = md5(@approval_id::text) AND status = 'pending' AND approval_id = @approval_id::text AND answer_command_id IS NULL RETURNING record_id;

-- Lets a pending approval that the command was to answer be answered again.
-- name: ReleaseApproval :many
UPDATE approval SET answer_command_id = NULL
WHERE session_id = @session_id AND answer_command_id = @command_id::text AND status = 'pending' RETURNING record_id;

-- name: LinkApproval :execrows
UPDATE approval SET call_key = @call_key::text, pending_call_key = NULL
WHERE record_id = @record_id AND call_key IS NULL
    AND (pending_call_key IS NULL OR pending_call_key = @call_key::text);

-- name: LinkReservedCards :many
UPDATE approval a SET call_key = @call_key::text, pending_call_key = NULL
WHERE a.session_id = @session_id AND a.turn_id = @turn_id AND a.pending_call_key = @call_key::text
    AND EXISTS (SELECT 1 FROM tool_call t WHERE t.session_id = a.session_id AND t.turn_id = a.turn_id AND t.call_key = a.pending_call_key)
RETURNING record_id;
