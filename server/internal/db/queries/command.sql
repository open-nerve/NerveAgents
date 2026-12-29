-- A command is open until finished_at is set. Every statement that changes one
-- says from which states, so that of two at the same time neither undoes the
-- other: a finished command stays finished.

-- name: CreateCommand :exec
INSERT INTO command (id, machine_id, session_id, kind, params, status, created_at, deadline_at)
VALUES (@id, @machine_id, @session_id, @kind, @params, 'pending', @created_at, @deadline_at);

-- The commands of a removed session are gone with it.
-- name: GetCommand :one
SELECT c.* FROM command c WHERE c.id = @id
    AND NOT EXISTS (SELECT 1 FROM session s WHERE s.id = c.session_id AND s.removed_at IS NOT NULL);

-- name: GetOpenCommand :one
SELECT * FROM command WHERE id = @id AND machine_id = @machine_id AND finished_at IS NULL;

-- name: LockOpenCommand :one
SELECT * FROM command WHERE id = @id AND machine_id = @machine_id AND finished_at IS NULL FOR UPDATE;

-- name: ListOpenCommands :many
SELECT id FROM command WHERE machine_id = @machine_id AND finished_at IS NULL ORDER BY created_at, id;

-- The next two leave out what somebody else has locked: such a command is being
-- finished, or deleted, which can take minutes.
-- name: MarkCommandsSent :many
UPDATE command SET status = 'sent' WHERE id IN (
    SELECT c.id FROM command c
    WHERE c.id = ANY(@ids::text[]) AND c.machine_id = @machine_id AND c.status IN ('pending', 'unknown')
    FOR UPDATE SKIP LOCKED
) RETURNING *;

-- name: MarkCommandsUnknown :many
UPDATE command SET status = 'unknown' WHERE id IN (
    SELECT c.id FROM command c
    WHERE c.id = ANY(@ids::text[]) AND c.machine_id = @machine_id AND c.status IN ('pending', 'sent')
    FOR UPDATE SKIP LOCKED
) RETURNING *;

-- name: MarkAllCommandsUnknown :many
UPDATE command SET status = 'unknown' WHERE finished_at IS NULL AND status IN ('pending', 'sent') RETURNING *;

-- The machine has not seen this command. Keep the parameters it will
-- actually receive, with the options in force at the time of redelivery.
-- name: RefreshCommandOptions :one
UPDATE command SET params = jsonb_set(params, '{options}', @options::jsonb)
WHERE id = @id AND kind IN ('prompt', 'set_option') AND finished_at IS NULL
RETURNING params;

-- The text of a prompt is in the record of the message too, and is not kept twice.
-- name: FinishCommand :one
UPDATE command SET status = @status, result = @result, error = @error, finished_at = @now::timestamptz, params = params - 'text'
WHERE id = @id AND finished_at IS NULL RETURNING *;

-- Whether it is still open what has become of a prompt of the session.
-- name: HasOpenPrompt :one
SELECT EXISTS (
    SELECT 1 FROM command WHERE session_id = @session_id::text AND kind = 'prompt' AND finished_at IS NULL
);

-- Whether the machine has been sent the prompt of the turn, and has not said yet what
-- has become of it.
-- name: IsPromptSent :one
SELECT EXISTS (
    SELECT 1 FROM command WHERE session_id = @session_id::text AND kind = 'prompt' AND status = 'sent'
      AND params->>'turnId' = @turn_id::text
);

-- For a turn that has not begun: whether a cancel is on its way, or has come before the
-- prompt and found no turn.
-- name: HasUserCancelled :one
SELECT EXISTS (
    SELECT 1 FROM command WHERE session_id = @session_id::text AND kind = 'cancel'
      AND (finished_at IS NULL OR error->>'code' = 'no_turn_in_progress')
      AND params->>'turnId' = @turn_id::text
);

-- Whether a later command changes the same option of the session, or has tried to.
-- name: IsOptionChangedLater :one
SELECT EXISTS (
    SELECT 1 FROM command WHERE session_id = @session_id::text AND kind = 'set_option' AND id > @id::text
      AND params->>'option' = @option::text
);

-- A prompt can take a different permission mode only by the user's later
-- choice. An older or failed choice cannot justify changing its permissions.
-- name: IsModeChosenLater :one
SELECT EXISTS (
    SELECT 1 FROM command WHERE session_id = @session_id::text AND kind = 'set_option' AND id > @id::text
      AND status IN ('sent', 'done') AND params->>'option' = 'mode' AND params->>'value' = @mode::text
);
