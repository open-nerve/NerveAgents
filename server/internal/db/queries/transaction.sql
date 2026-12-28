-- What has become of a transaction whose connection broke during the commit.

-- The id of the transaction, or nothing if it has not changed anything yet.
-- name: GetTransactionID :one
SELECT COALESCE(pg_current_xact_id_if_assigned()::text, '')::text AS id;

-- 'committed', 'aborted' or 'in progress'. The database remembers it for long enough.
-- name: GetTransactionStatus :one
SELECT COALESCE(pg_xact_status(@id::text::xid8), '')::text AS status;
