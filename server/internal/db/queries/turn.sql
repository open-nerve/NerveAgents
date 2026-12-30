-- has_end tells whether the turn has its turn_end. It says more than ended_at,
-- which a turn that was added while another one was in progress has from the start.
-- name: GetTurn :one
SELECT sqlc.embed(turn), EXISTS (SELECT 1 FROM record r WHERE r.turn_id = turn.id AND r.kind = 'turn_end') AS has_end
FROM turn WHERE turn.id = @id;

-- name: GetActiveTurn :one
SELECT * FROM turn WHERE session_id = @session_id AND ended_at IS NULL;

-- name: HasTurns :one
SELECT EXISTS (SELECT 1 FROM turn WHERE session_id = @session_id);

-- The turn gets the next number of its session, which has to be locked.
-- name: CreateTurn :one
INSERT INTO turn (id, session_id, number, status, started_at, ended_at)
SELECT @id, @session_id, COALESCE(max(number), 0) + 1, @status, @started_at, sqlc.narg(ended_at)::timestamptz
FROM turn WHERE session_id = @session_id
RETURNING *;

-- name: SetTurnStatus :one
UPDATE turn SET status = @status WHERE id = @id RETURNING *;

-- name: EndTurn :one
UPDATE turn SET status = @status, ended_at = @now::timestamptz, usage = @usage WHERE id = @id RETURNING *;

-- name: SetToolMode :exec
UPDATE turn SET tool_mode = @tool_mode WHERE session_id = @session_id AND id = @id;

-- A recovery end can arrive before the result proving whether dispatch
-- ever happened. Do not use a different turn's prompt as evidence.
-- name: WaitingForPrompt :one
SELECT EXISTS (
    SELECT 1 FROM command WHERE session_id = @session_id::text AND kind = 'prompt'
        AND finished_at IS NULL AND params->>'turnId' = @turn_id::text
);
