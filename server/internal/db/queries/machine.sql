-- name: CreateMachine :exec
INSERT INTO machine (id, name, credential_hash, os, created_at)
VALUES (@id, @name, @credential_hash, @os::jsonb, @created_at);

-- name: GetMachine :one
SELECT * FROM machine WHERE id = @id;

-- name: ListMachines :many
SELECT * FROM machine ORDER BY created_at, id;

-- name: RenameMachine :one
UPDATE machine SET name = @name WHERE id = @id RETURNING *;

-- name: DeleteMachine :execrows
DELETE FROM machine WHERE id = @id;

-- name: SetMachineVersions :execrows
UPDATE machine SET edge_version = @edge_version::text, protocol_version = @protocol_version::integer
WHERE id = @id;

-- name: SetMachineStatus :execrows
UPDATE machine SET os = @os::jsonb, agents = @agents::jsonb WHERE id = @id;

-- name: SetMachineSeen :execrows
UPDATE machine SET last_seen_at = @now::timestamptz WHERE id = @id;
