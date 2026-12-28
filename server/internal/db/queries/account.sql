-- Does nothing if there is an account already.
-- name: CreateAccount :exec
INSERT INTO account (id, password_hash, updated_at) VALUES (1, @password_hash, @now)
ON CONFLICT (id) DO NOTHING;

-- name: GetPasswordHash :one
SELECT password_hash FROM account WHERE id = 1;

-- The password cannot be changed until the transaction has ended.
-- name: LockPasswordHash :one
SELECT password_hash FROM account WHERE id = 1 FOR SHARE;

-- Changes nothing if old_hash is no longer the current one.
-- name: ReplacePasswordHash :execrows
UPDATE account SET password_hash = @new_hash, updated_at = @now
WHERE id = 1 AND password_hash = @old_hash;
