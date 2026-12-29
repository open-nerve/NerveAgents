-- What has become of a transaction whose connection broke during the commit.
--
-- An id alone does not tell that. If PostgreSQL crashes before the id is on the disk, it
-- gives the same id to another transaction afterwards. But a crash also resets all
-- statistics, which an orderly restart does not. So the time of the last reset shows
-- whether there was a crash in between. All of them have the same; sqlc knows this one.

-- The id of the transaction, or nothing if it has not changed anything yet, and that time.
-- name: GetTransactionMark :one
SELECT COALESCE(EXTRACT(epoch FROM pg_stat_get_bgwriter_stat_reset_time())::text, '')::text AS statistics_since,
    COALESCE(pg_current_xact_id_if_assigned()::text, '')::text AS id;

-- 'committed', 'aborted' or 'in progress', which the database remembers for long enough, or
-- 'forgotten' if it has crashed since. It is one statement, so that no crash fits in
-- between. After a crash the id must not even be looked for: it can be in the future.
-- name: GetTransactionStatus :one
SELECT (CASE WHEN EXTRACT(epoch FROM pg_stat_get_bgwriter_stat_reset_time())::text = @statistics_since::text
    THEN COALESCE(pg_xact_status(@id::text::xid8), '') ELSE 'forgotten' END)::text AS status;
