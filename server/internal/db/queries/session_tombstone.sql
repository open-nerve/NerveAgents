-- Returns 0 for a machine that is being removed, whose tombstones go with it. Then
-- it does not wait for the row of the machine either, which the deletion holds.
-- name: CreateTombstone :execrows
INSERT INTO session_tombstone (session_id, machine_id, created_at)
SELECT @session_id, m.id, @now::timestamptz FROM machine m
WHERE m.id = @machine_id AND m.credential_hash <> ''::bytea FOR KEY SHARE SKIP LOCKED;

-- The deleted sessions that the machine still has to close, without those that it
-- has been told to and that are not settled yet.
-- name: ListSessionsToClose :many
SELECT t.session_id FROM session_tombstone t
WHERE t.machine_id = @machine_id AND NOT EXISTS (
    SELECT 1 FROM command c
    WHERE c.machine_id = t.machine_id AND c.finished_at IS NULL
      AND c.kind = 'close_session' AND c.params->>'sessionId' = t.session_id
) ORDER BY t.created_at, t.session_id;

-- name: DeleteTombstone :exec
DELETE FROM session_tombstone WHERE session_id = @session_id AND machine_id = @machine_id;
