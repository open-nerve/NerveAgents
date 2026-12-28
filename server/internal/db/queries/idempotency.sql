-- name: FindIdempotencyKey :one
SELECT * FROM idempotency_key WHERE key = @key AND created_at > @after;

-- name: CreateIdempotencyKey :exec
INSERT INTO idempotency_key (key, request_hash, created_at) VALUES (@key, @request_hash, @created_at);

-- name: StoreIdempotentAnswer :exec
UPDATE idempotency_key SET status = @status::integer, body = @body::bytea WHERE key = @key;

-- name: DeleteIdempotencyKey :exec
DELETE FROM idempotency_key WHERE key = @key;

-- name: DeleteOldIdempotencyKeys :exec
DELETE FROM idempotency_key WHERE created_at <= @until;
