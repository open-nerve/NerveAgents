-- name: CreateEnrollCode :exec
INSERT INTO enroll_code (id, code_hash, created_at, expires_at) VALUES (@id, @code_hash, @created_at, @expires_at);

-- name: GetEnrollCode :one
SELECT * FROM enroll_code WHERE id = @id;

-- name: FindEnrollCode :one
SELECT * FROM enroll_code WHERE code_hash = @code_hash;

-- name: ListEnrollCodes :many
SELECT * FROM enroll_code WHERE created_at > @after ORDER BY created_at DESC, id DESC;

-- name: DeleteOldEnrollCodes :exec
DELETE FROM enroll_code WHERE created_at <= @until;

-- Takes the code, if it can still be used. Of several who try at the same time
-- only one does: the others wait for it, and then find the code used.
-- name: UseEnrollCode :one
UPDATE enroll_code SET used_at = @now::timestamptz
WHERE code_hash = @code_hash AND used_at IS NULL AND revoked_at IS NULL AND expires_at > @now::timestamptz RETURNING id;

-- name: RevokeEnrollCode :execrows
UPDATE enroll_code SET revoked_at = @now::timestamptz
WHERE id = @id AND used_at IS NULL AND revoked_at IS NULL AND expires_at > @now::timestamptz;
