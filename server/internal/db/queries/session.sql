-- name: GetSession :one
SELECT * FROM session WHERE id = $1;

-- Later changes to the session wait until the transaction has ended.
-- name: LockSession :one
SELECT * FROM session WHERE id = $1 FOR UPDATE;

-- name: SetSessionTitle :exec
UPDATE session SET title = $2 WHERE id = $1;

-- name: DeleteSession :exec
DELETE FROM session WHERE id = $1;
