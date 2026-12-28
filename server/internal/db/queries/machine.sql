-- name: CreateMachine :exec
INSERT INTO machine (id, name, credential_hash, os, created_at)
VALUES (@id, @name, @credential_hash, @os::jsonb, @created_at);

-- name: GetMachine :one
SELECT * FROM machine WHERE id = @id;

-- name: ListMachines :many
SELECT * FROM machine ORDER BY created_at, id;

-- name: RenameMachine :one
UPDATE machine SET name = @name WHERE id = @id RETURNING *;

-- No credential has an empty hash, so none is accepted any more.
-- name: RevokeMachineCredential :execrows
UPDATE machine SET credential_hash = ''::bytea WHERE id = @id;

-- name: DeleteMachine :execrows
DELETE FROM machine WHERE id = @id;

-- Changes nothing if the credential has been revoked since it was checked.
-- name: SetMachineVersions :execrows
UPDATE machine SET edge_version = @edge_version::text, protocol_version = @protocol_version::integer
WHERE id = @id AND credential_hash = @credential_hash;

-- name: SetMachineStatus :execrows
UPDATE machine SET os = @os::jsonb, agents = @agents::jsonb WHERE id = @id;

-- name: SetMachineSeen :execrows
UPDATE machine SET last_seen_at = @now::timestamptz WHERE id = @id;
