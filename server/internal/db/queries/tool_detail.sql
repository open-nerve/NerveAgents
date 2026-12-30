-- Locate only the requested call and its original scope. Never consult the
-- session's latest thread, which a later prompt might already have changed.
-- name: GetToolDetailTarget :one
SELECT sqlc.embed(c), s.agent, p.id AS project_id, p.path, m.id AS machine_id,
       m.protocol_version, (t.ended_at IS NOT NULL)::boolean AS ended
FROM tool_call c
JOIN session s ON s.id = c.session_id AND s.removed_at IS NULL
JOIN project p ON p.id = s.project_id
JOIN machine m ON m.id = p.machine_id AND m.credential_hash <> ''::bytea
JOIN turn t ON t.id = c.turn_id AND t.session_id = s.id AND t.tool_mode = 'enabled'
WHERE c.session_id = @session_id AND c.call_key = @call_key;
