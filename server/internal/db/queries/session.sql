-- name: GetSession :one
SELECT * FROM session WHERE id = $1;

-- Later changes to the session wait until the transaction has ended.
-- name: LockSession :one
SELECT * FROM session WHERE id = $1 FOR UPDATE;

-- For a title that the user has chosen, which the agent does not replace.
-- name: SetSessionTitle :exec
UPDATE session SET title = $2, title_by_user = true WHERE id = $1;

-- name: DeleteSession :exec
DELETE FROM session WHERE id = $1;

-- name: IsSessionOfMachine :one
SELECT EXISTS (SELECT 1 FROM session s JOIN project p ON p.id = s.project_id WHERE s.id = @id AND p.machine_id = @machine_id);

-- The next two change nothing, and return 0, if there is nothing new.
-- A title that the user has chosen stays.
-- name: SetReportedTitle :execrows
UPDATE session SET title = @title::text WHERE id = @id AND NOT title_by_user AND title IS DISTINCT FROM @title::text;

-- name: SetSessionOptions :execrows
UPDATE session SET options = @options::jsonb, chosen_options = @chosen_options::jsonb
WHERE id = @id AND (options IS DISTINCT FROM @options::jsonb OR chosen_options <> @chosen_options::jsonb);

-- Changes one of the chosen options, and leaves the others.
-- name: ChooseSessionOption :exec
UPDATE session SET chosen_options = chosen_options || jsonb_build_object(@option::text, @value::text) WHERE id = @id;

-- name: SetNativeSessionID :exec
UPDATE session SET native_session_id = @native_session_id::text WHERE id = @id;

-- Sorts the session before the others in the lists.
-- name: SetSessionUpdated :exec
UPDATE session SET updated_at = @now::timestamptz WHERE id = @id;

-- The largest seq that was handled never goes down. If nothing is new, nothing is
-- written.
-- name: SetLastSeq :exec
UPDATE session SET last_seq = @last_seq WHERE id = @id AND last_seq < @last_seq;
