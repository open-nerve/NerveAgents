-- The key of a request about a session is deleted with it, by the reference. That can
-- take minutes, for which nobody may wait: the statements below leave out what
-- somebody else has locked.

-- name: FindIdempotencyKey :one
SELECT * FROM idempotency_key WHERE key = @key AND created_at > @after;

-- The session of a request can be unknown, or be going at this moment. Then the key
-- stays without one, and is kept as long as all others. That does no harm: the answer
-- says that there is no such session or, if the server has stopped meanwhile, that the
-- outcome is unknown. Nothing of the session is in it.
-- name: CreateIdempotencyKey :exec
INSERT INTO idempotency_key (key, request_hash, created_at, session_id) VALUES (@key, @request_hash, @created_at, (
    SELECT id FROM session WHERE id = sqlc.narg(session_id)::text FOR KEY SHARE SKIP LOCKED
));

-- name: StoreIdempotentAnswer :exec
UPDATE idempotency_key SET status = @status::integer, body = @body::bytea
WHERE key = (SELECT k.key FROM idempotency_key k WHERE k.key = @key FOR UPDATE SKIP LOCKED);

-- name: DeleteIdempotencyKey :exec
DELETE FROM idempotency_key WHERE key = (SELECT k.key FROM idempotency_key k WHERE k.key = @key FOR UPDATE SKIP LOCKED);

-- name: DeleteOldIdempotencyKeys :exec
DELETE FROM idempotency_key WHERE key IN (
    SELECT k.key FROM idempotency_key k WHERE k.created_at <= @until FOR UPDATE SKIP LOCKED
);

-- For a session that is removed, whose data is deleted later. The caller has the
-- session, so nobody else is deleting them.
-- name: DeleteIdempotencyKeysOfSession :exec
DELETE FROM idempotency_key WHERE session_id = @session_id::text;
