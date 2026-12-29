-- name: CreateWebSession :exec
INSERT INTO web_session (id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4);

-- name: FindWebSession :one
SELECT * FROM web_session WHERE token_hash = @token_hash AND expires_at > @now;

-- name: IsWebSession :one
SELECT EXISTS (SELECT 1 FROM web_session WHERE id = @id AND expires_at > @now);

-- name: RenewWebSession :execrows
UPDATE web_session SET expires_at = @expires_at WHERE id = @id;

-- name: DeleteWebSession :execrows
DELETE FROM web_session WHERE id = @id;

-- name: DeleteOtherWebSessions :many
DELETE FROM web_session WHERE id <> @id RETURNING id;

-- The one with this token, and all that have expired.
-- name: DeletePreviousWebSessions :many
DELETE FROM web_session WHERE token_hash = @token_hash OR expires_at <= @now RETURNING id;
