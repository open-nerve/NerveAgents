-- A session with a removed_at is gone, although its data is still being deleted:
-- only the statements that see to that find it.

-- name: GetSession :one
SELECT * FROM session WHERE id = $1 AND removed_at IS NULL;

-- Later changes to the session wait until the transaction has ended. The deletion
-- of a removed session holds its row too, which can take minutes; the condition
-- keeps everybody from waiting for that. Unlike the deletion, this lock leaves the
-- session to those who only want to refer to it.
-- name: LockSession :one
SELECT * FROM session WHERE id = $1 AND removed_at IS NULL FOR NO KEY UPDATE;

-- Keeps the machine of the session from being deleted until the transaction has
-- ended. Returns 0 if it is being removed, and does not wait for that, or if there is
-- no such session. It has to come before LockSession, as the deletion takes the
-- machine first and its sessions later.
-- name: KeepMachineOfSession :execrows
SELECT 1 FROM session s JOIN project p ON p.id = s.project_id JOIN machine m ON m.id = p.machine_id
WHERE s.id = @id AND s.removed_at IS NULL AND m.credential_hash <> ''::bytea FOR KEY SHARE OF m SKIP LOCKED;

-- name: CreateSession :exec
INSERT INTO session (id, project_id, agent, chosen_options, created_at, updated_at)
VALUES (@id, @project_id, @agent, @chosen_options, @now, @now);

-- The columns of the turn are those of the one in progress; they are NULL if there
-- is none.
-- name: GetSessionWithTurn :one
SELECT sqlc.embed(s), t.id AS turn_id, t.number AS turn_number, t.status AS turn_status, t.started_at AS turn_started_at
FROM session s LEFT JOIN turn t ON t.session_id = s.id AND t.ended_at IS NULL
WHERE s.id = @id AND s.removed_at IS NULL;

-- name: ListSessionsWithTurn :many
SELECT sqlc.embed(s), t.id AS turn_id, t.number AS turn_number, t.status AS turn_status, t.started_at AS turn_started_at
FROM session s LEFT JOIN turn t ON t.session_id = s.id AND t.ended_at IS NULL
WHERE s.project_id = @project_id AND s.removed_at IS NULL ORDER BY s.updated_at DESC, s.id DESC;

-- name: ListSessionIDs :many
SELECT id FROM session WHERE project_id = @project_id AND removed_at IS NULL ORDER BY created_at, id;

-- Where the session is worked on.
-- name: GetSessionPlace :one
SELECT p.machine_id, p.path FROM session s JOIN project p ON p.id = s.project_id WHERE s.id = @id AND s.removed_at IS NULL;

-- For a title that the user has chosen, which the agent does not replace.
-- name: SetSessionTitle :exec
UPDATE session SET title = $2, title_by_user = true WHERE id = $1;

-- name: MarkSessionRemoved :exec
UPDATE session SET removed_at = @now::timestamptz WHERE id = @id;

-- name: ListRemovedSessions :many
SELECT id FROM session WHERE removed_at IS NOT NULL ORDER BY removed_at, id;

-- Deletes the session with all of its data. Does nothing, and returns 0, if somebody
-- else is deleting it already, or its machine, with which it goes too. The deletion
-- of the machine waits for this one: it deletes the commands first and then the
-- sessions, so that each could otherwise wait for what the other has.
--
-- The lock is the weakest that no two can have, so that those who only refer to the
-- session, which takes no time, are waited for and do not count as deleting it.
-- name: DeleteSession :execrows
DELETE FROM session WHERE id IN (
    SELECT s.id FROM session s JOIN project p ON p.id = s.project_id JOIN machine m ON m.id = p.machine_id
    WHERE s.id = $1 FOR NO KEY UPDATE OF s SKIP LOCKED FOR KEY SHARE OF m SKIP LOCKED
);

-- name: IsSessionOfMachine :one
SELECT EXISTS (
    SELECT 1 FROM session s JOIN project p ON p.id = s.project_id
    WHERE s.id = @id AND p.machine_id = @machine_id AND s.removed_at IS NULL
);

-- The next two change nothing, and return 0, if there is nothing new.
-- A title that the user has chosen stays.
-- name: SetReportedTitle :execrows
UPDATE session SET title = @title::text WHERE id = @id AND NOT title_by_user AND title IS DISTINCT FROM @title::text;

-- name: SetSessionOptions :execrows
UPDATE session SET options = @options::jsonb, chosen_options = @chosen_options::jsonb
WHERE id = @id AND (options IS DISTINCT FROM @options::jsonb OR chosen_options <> @chosen_options::jsonb);

-- The chosen options, with the new values of those that the machine is still
-- changing. The last value of each key wins. Reconciliation may finish a
-- newer change before discarding an older one that never reached the machine.
-- A successful change already counts through chosen_options, even if the
-- agent chose a different value from the one requested.
-- On resend only include changes already sent on this connection. In
-- particular a later unseen choice might still expire without taking effect.
-- name: GetOptionsForCommand :one
WITH changing AS (
    SELECT c.id, c.params->>'option' AS name, c.params->>'value' AS value, c.status
    FROM command c
    WHERE c.session_id = @id::text AND c.kind = 'set_option' AND c.finished_at IS NULL
      AND NOT EXISTS (
          SELECT 1 FROM command newer
          WHERE newer.session_id = c.session_id AND newer.kind = 'set_option' AND newer.id > c.id
            AND newer.params->>'option' = c.params->>'option' AND newer.status = 'done'
      )
)
SELECT (s.chosen_options || COALESCE((
    SELECT jsonb_object_agg(name, value ORDER BY id) FROM changing
    WHERE NOT @resending::boolean OR status = 'sent'
), '{}'))::jsonb AS options,
EXISTS (SELECT 1 FROM changing WHERE name = 'mode' AND status <> 'sent') AS reconciling_mode
FROM session s WHERE s.id = @id::text;

-- Changes one of the chosen options, and leaves the others.
-- name: ChooseSessionOption :exec
UPDATE session SET chosen_options = chosen_options || jsonb_build_object(@option::text, @value::text) WHERE id = @id;

-- name: SetNativeSessionID :exec
UPDATE session SET native_session_id = @native_session_id::text WHERE session.id = @id
    AND NOT EXISTS (SELECT 1 FROM command c WHERE c.session_id = @id
        AND c.kind = 'prompt' AND c.id > @command_id::text);

-- Sorts the session before the others in the lists.
-- name: SetSessionUpdated :exec
UPDATE session SET updated_at = @now::timestamptz WHERE id = @id;

-- The largest seq that was handled never goes down. If nothing is new, nothing is
-- written.
-- name: SetLastSeq :exec
UPDATE session SET last_seq = @last_seq WHERE id = @id AND last_seq < @last_seq;
