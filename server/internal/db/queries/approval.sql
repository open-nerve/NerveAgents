-- name: GetApproval :one
SELECT * FROM approval WHERE session_id = @session_id AND md5(approval_id) = md5(@approval_id::text);

-- name: ListApprovals :many
SELECT * FROM approval WHERE record_id = ANY(@record_ids::bigint[]) ORDER BY record_id;

-- name: CreateApproval :exec
INSERT INTO approval (record_id, session_id, turn_id, approval_id, status, resolved_at)
VALUES (@record_id, @session_id, @turn_id, @approval_id, @status, @resolved_at);

-- name: ResolveApproval :exec
UPDATE approval SET status = @status, option_id = @option_id, resolved_at = @now::timestamptz WHERE record_id = @record_id;

-- name: HasPendingApprovals :one
SELECT EXISTS (SELECT 1 FROM approval WHERE turn_id = @turn_id AND status = 'pending');

-- name: ExpireApprovals :many
UPDATE approval SET status = 'expired', resolved_at = @now::timestamptz
WHERE turn_id = @turn_id AND status = 'pending' RETURNING record_id;

-- Lets a pending approval that the command was to answer be answered again.
-- name: ReleaseApproval :many
UPDATE approval SET answer_command_id = NULL
WHERE session_id = @session_id AND answer_command_id = @command_id::text AND status = 'pending' RETURNING record_id;
