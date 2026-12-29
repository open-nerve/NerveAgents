-- name: GetProject :one
SELECT * FROM project WHERE id = @id;

-- name: ListProjects :many
SELECT * FROM project WHERE machine_id = @machine_id ORDER BY created_at, id;

-- name: IsProjectPath :one
SELECT EXISTS (SELECT 1 FROM project WHERE machine_id = @machine_id AND md5(path) = md5(@path::text));

-- Returns 0 if the machine has a project with this path already. If that one is just
-- being created or deleted, it waits for the outcome. The machine has to be kept.
-- name: CreateProject :execrows
INSERT INTO project (id, machine_id, path, name, created_at) VALUES (@id, @machine_id, @path, @name, @created_at)
ON CONFLICT (machine_id, md5(path)) DO NOTHING;

-- name: RenameProject :one
UPDATE project SET name = @name WHERE id = @id RETURNING *;

-- Keeps the project from being deleted until the transaction has ended. Returns 0 if
-- it is gone or being deleted, and does not wait for that.
-- name: KeepProject :execrows
SELECT 1 FROM project WHERE id = @id FOR KEY SHARE SKIP LOCKED;

-- Waits for those who keep the project; nobody can keep it any more until the
-- transaction has ended. Returns 0 if it is gone.
-- name: LockProject :execrows
SELECT 1 FROM project WHERE id = @id FOR UPDATE;

-- name: HasSessions :one
SELECT EXISTS (SELECT 1 FROM session WHERE project_id = @project_id AND removed_at IS NULL);

-- name: DeleteProject :exec
DELETE FROM project WHERE id = @id;
