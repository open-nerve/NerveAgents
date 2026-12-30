#!/usr/bin/env bash
# 运维脚本共用同一套 Compose 选择和数据库校验。
compose() {
    if [[ -n ${COMPOSE_FILE:-} ]]; then
        docker compose "$@"
    else
        (cd -- "${deploy:?missing deployment directory}" && docker compose "$@")
    fi 2>/dev/null
}
pg() { compose exec -T postgres "$@"; }
sql() { pg psql -X -qAt -U na -v ON_ERROR_STOP=1 -d "$1" -c "$2"; }

# 与 server/internal/db/migrations 同步。源库和导入后的候选库都要完整。
version_check() {
    case "$1" in
        2|3) echo "(SELECT bool_and(is_applied IS TRUE)
            AND array_agg(version_id ORDER BY id)=ARRAY(SELECT generate_series(0,$1::bigint))
            FROM public.goose_db_version)" ;;
        *) return 1 ;;
    esac
}

database_check() {
    local tables='' versions
    versions=$(version_check "$1") || return 1
    if [[ $1 == 3 ]]; then tables=",'record_receipt','tool_scope','tool_scope_turn','tool_call','tool_segment'"; fi
    echo "SELECT value FROM public.schema_info
        WHERE key='product' AND EXISTS (SELECT FROM public.account WHERE id=1)
        AND $versions
        AND NOT EXISTS (
            SELECT FROM unnest(ARRAY[
                'goose_db_version','schema_info','account','web_session','enroll_code','machine',
                'project','session','turn','record','approval','command','idempotency_key','session_tombstone'$tables
            ]) required(name)
            WHERE NOT EXISTS (
                SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
                    AND relname=required.name AND relkind='r' AND relpersistence='p'
            )
        )"
}

complete_database() {
    local product check
    check=$(database_check "$2") && product=$(sql "$1" "$check") || return 1
    [[ $product == nerveagents ]]
}

# 同名库不能证明选对了部署。接受已有产品标记的库和空库，不能只查 public 下的表。
safe_target() {
    local kind product
    kind=$(sql na "SELECT CASE
        WHEN EXISTS (SELECT FROM pg_class WHERE relnamespace=to_regnamespace('public')
            AND relname='schema_info' AND relkind='r') THEN 'marked'
        WHEN NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema')
            AND left(nspname,3)<>'pg_')
            AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace=to_regnamespace('public'))
            AND NOT EXISTS (SELECT FROM pg_depend WHERE refclassid='pg_namespace'::regclass
                AND refobjid=to_regnamespace('public'))
            AND NOT EXISTS (SELECT FROM pg_largeobject_metadata)
            AND NOT EXISTS (SELECT FROM pg_extension WHERE extname<>'plpgsql')
        THEN 'empty' ELSE 'other' END") || return 1
    if [[ $kind == empty ]]; then return 0; fi
    [[ $kind == marked ]] || return 1
    # 不能用恢复入口绕过旧部署的冻结和迁移核对。
    product=$(sql na "SELECT value FROM public.schema_info WHERE key='product'
        AND $(version_check 3)") || return 1
    [[ $product == nerveagents ]]
}

# 与 restore.sh 共用容器锁。服务器重建后仍以 PostgreSQL 中的切换进度为准。
no_pending_upgrade() {
    local present pending
    present=$(sql postgres "SELECT to_regclass('public.na_upgrade_log') IS NOT NULL") || return 1
    [[ $present == f ]] && return 0
    pending=$(sql postgres "SELECT count(*) FROM public.na_upgrade_log WHERE phase NOT IN ('opening','rolled_back','superseded')") || return 1
    [[ $pending == 0 ]]
}

# 普通恢复也会更换库编号。原库仍需旧页时必须先走保留过渡信息的修复流程。
needs_previous_web() {
    local present
    [[ $1 =~ ^[0-9]+$ ]] || return 1
    present=$(sql postgres "SELECT to_regclass('public.na_upgrade_log') IS NOT NULL") || return 1
    case "$present" in
        f) echo f ;;
        t) sql postgres "SELECT EXISTS (SELECT FROM public.na_upgrade_log
            WHERE candidate_oid=$1 AND phase='opening' AND previous_web)" ;;
        *) return 1 ;;
    esac
}

# 独立子进程负责清理半份备份，不覆盖调用方的退出处理。
backup_database() (
    local db=$1 target=$2 part
    # 在目标目录创建私有文件。最后一次性建立新文件名，不能盖掉并发创建的文件。
    part=$(mktemp -- "$(dirname -- "$target")/.na-backup.XXXXXXXXXX" 2>/dev/null) ||
        fail 'Cannot create a private backup. Check directory permissions and free space.'
    trap 'rm -f -- "$part" 2>/dev/null' EXIT
    trap 'exit 1' INT TERM HUP

    if ! { compose exec -T postgres pg_dump -U na -d "$db" -Fc --compress=none --no-owner --no-privileges |
            gzip -n >"$part"; } 2>/dev/null; then
        fail 'Backup failed. No backup was delivered. Check Compose settings, PostgreSQL and available disk space.'
    fi
    sync -d -- "$part" 2>/dev/null ||
        fail 'Cannot flush backup data. No file was delivered. Check free space on the destination.'
    ln -T -- "$part" "$target" 2>/dev/null ||
        fail 'Cannot publish the backup. Check free space and use a new file on a filesystem supporting hard links.'
    sync -- "$(dirname -- "$target")" 2>/dev/null ||
        fail 'Cannot flush the backup directory. Verify storage before continuing.'
)

# 导入和身份检查在同一个连接中完成。提交前确认 gzip 和 pg_restore 均成功。
import_database() {
    local backup=$1 stage=$2 guard=$3
    {
        printf 'BEGIN;\n%s\n' "$guard"
        gzip -dc <"$backup" | pg pg_restore --file=- --exit-on-error --no-owner --no-privileges || return 1
        echo 'COMMIT;'
    } | pg psql -X -qAt -U na -d "$stage" -v ON_ERROR_STOP=1 >/dev/null
}

# 对照同一笔事务中的锁定记录，核对改名前后两库身份。未封存前不能选用候选库。
guard() {
    local generation=${3:-$id}
    echo "DO \$\$ BEGIN
        PERFORM 1 FROM public.na_upgrade_log l
            JOIN pg_database s ON s.oid=l.source_oid AND s.datname='na_source_$generation'
            JOIN pg_database d ON d.oid=l.candidate_oid AND d.datname='na_upgrade_$generation'
            WHERE l.id='$generation' AND l.phase='$1' AND l.owner_oid=current_user::regrole
                AND l.owner_oid=s.datdba AND l.owner_oid=d.datdba AND $2
            FOR UPDATE OF l;
        IF NOT FOUND THEN RAISE EXCEPTION 'upgrade state changed'; END IF;
    END \$\$;"
}

# 两个 dblink 连接先占住各自的库。另一个维护连接提交禁止新连接后，
# 排除其他写者，再在这两条连接上开始读。核对结束时两个库仍被封存。
# 数据比较事务回滚，dblink 扩展不留在维护库，封存事务独立生效。
compare_databases() {
    local differences seal
    [[ $1 =~ ^na_source_[0-9a-f]{32}$ && $2 == "na_upgrade_${1#na_source_}" && ( $3 == 2 || $3 == 3 ) ]] || return 1
    [[ $4 == frozen || $4 == checking || $4 == verified ]] || return 1
    seal="BEGIN;
        ALTER DATABASE $1 ALLOW_CONNECTIONS false;
        ALTER DATABASE $2 ALLOW_CONNECTIONS false;
        $(guard "$4" "NOT s.datallowconn AND NOT d.datallowconn AND l.source_version=$3" "${1#na_source_}")
        COMMIT;"
    differences=$(pg psql -X -qAt -v ON_ERROR_STOP=1 -U na -d postgres -v src="$1" -v dst="$2" -v old="$3" \
        -v seal="$seal" -v src_check="$(database_check "$3")" -v dst_check="$(database_check 3)" <<'SQL'
BEGIN;
CREATE EXTENSION IF NOT EXISTS dblink;
CREATE TEMP TABLE differences (kind text, n bigint);
CREATE TEMP TABLE expected (old integer,src name,dst name);
INSERT INTO expected VALUES (:old,:'src',:'dst');
SELECT dblink_connect('src','user=na dbname=' || :'src') AS connected \gset
SELECT dblink_connect('dst','user=na dbname=' || :'dst') AS connected \gset
SELECT dblink_exec('user=na dbname=postgres',:'seal') AS sealed \gset
DO $$
DECLARE
    reader1 int;
    reader2 int;
BEGIN
    SELECT pid INTO STRICT reader1 FROM dblink('src','SELECT pg_backend_pid()') AS p(pid int);
    SELECT pid INTO STRICT reader2 FROM dblink('dst','SELECT pg_backend_pid()') AS p(pid int);
    IF EXISTS (SELECT FROM pg_stat_activity a, expected e
               WHERE a.datname IN (e.src,e.dst) AND a.pid NOT IN (reader1,reader2))
        OR EXISTS (SELECT FROM pg_prepared_xacts a, expected e WHERE a.database IN (e.src,e.dst))
    THEN RAISE EXCEPTION 'another database client is present';
    END IF;
    PERFORM dblink_exec('src','BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    PERFORM dblink_exec('dst','BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
END $$;
-- Both database connections can override the maintenance role's defaults.
INSERT INTO differences SELECT 'durability',1 WHERE
    NOT EXISTS (SELECT FROM dblink('src','SHOW synchronous_commit') AS p(mode text) WHERE p.mode='on')
    OR NOT EXISTS (SELECT FROM dblink('dst','SHOW synchronous_commit') AS p(mode text) WHERE p.mode='on');
INSERT INTO differences SELECT 'schema',1 WHERE
    NOT EXISTS (SELECT FROM dblink('src',:'src_check') AS p(product text) WHERE p.product='nerveagents')
    OR NOT EXISTS (SELECT FROM dblink('dst',:'dst_check') AS p(product text) WHERE p.product='nerveagents');
DO $$
DECLARE
    migrating boolean := (SELECT old=2 FROM expected);
    t record;
    before_sql text;
    after_sql text;
    n bigint;
    expected_id bigint;
BEGIN
    -- Only the migration history itself advances a sequence. Verify the
    -- precise new version row below, including its assigned primary key.
    FOR t IN SELECT unnest(ARRAY['goose_db_version_id_seq','record_id_seq']) AS name LOOP
        before_sql := format('SELECT last_value,is_called FROM public.%I', t.name);
        IF migrating AND t.name='goose_db_version_id_seq' THEN
            SELECT a.last_value + a.is_called::int INTO expected_id
                FROM dblink('src',before_sql) AS a(last_value bigint,is_called bool);
            SELECT count(*) INTO n FROM dblink('dst',before_sql) AS b(v bigint,called bool)
                WHERE b.v <> expected_id OR NOT b.called;
            INSERT INTO differences VALUES (t.name,n);
            SELECT count(*) INTO n FROM dblink('dst',format(
                'SELECT id FROM public.goose_db_version WHERE version_id=3 AND is_applied AND id=%s',expected_id)) AS b(id bigint);
            INSERT INTO differences VALUES ('goose_db_version',1-n);
        ELSE
            SELECT count(*) INTO n FROM dblink('src',before_sql) AS a(v bigint,called bool)
                CROSS JOIN dblink('dst',before_sql) AS b(v bigint,called bool)
                WHERE (a.v,a.called) IS DISTINCT FROM (b.v,b.called);
            INSERT INTO differences VALUES (t.name,n);
        END IF;
    END LOOP;

    FOR t IN SELECT * FROM (VALUES
        ('goose_db_version','id',NULL), ('schema_info','key',NULL),
        ('account','id',NULL), ('web_session','id',NULL), ('enroll_code','id',NULL),
        ('machine','id',NULL), ('project','id',NULL), ('command','id',NULL),
        ('idempotency_key','key',NULL), ('session_tombstone','session_id',NULL),
        ('session','id','{"revision":0}'),
        ('turn','id','{"revision":0,"tool_mode":"legacy","tool_incomplete":false}'),
        ('record','id','{"revision":0}'),
        ('approval','record_id','{"revision":0,"segment_id":null,"call_key":null,"pending_call_key":null}'),
        ('record_receipt','session_id,seq','new'), ('tool_scope','session_id,turn_id,scope_id','new'),
        ('tool_scope_turn','session_id,turn_id,scope_id,thread_id,native_turn_id','new'),
        ('tool_call','record_id','new'), ('tool_segment','segment_id','new')
    ) AS v(name,keys,extra) LOOP
        after_sql := format('SELECT jsonb_build_array(%s),to_jsonb(r) FROM public.%I r',t.keys,t.name);
        before_sql := after_sql;
        IF migrating AND t.extra='new' THEN
            before_sql := 'SELECT NULL::jsonb,NULL::jsonb WHERE false';
        ELSIF migrating AND t.extra IS NOT NULL THEN
            before_sql := format('SELECT jsonb_build_array(%s),to_jsonb(r) || %L::jsonb FROM public.%I r',t.keys,t.extra,t.name);
        ELSIF migrating AND t.name='goose_db_version' THEN
            after_sql := after_sql || format(' WHERE id <> %s',expected_id);
        END IF;
        SELECT count(*) INTO n FROM dblink('src',before_sql) AS a(k jsonb,v jsonb)
            FULL JOIN dblink('dst',after_sql) AS b(k jsonb,v jsonb) USING (k)
            WHERE a.v IS DISTINCT FROM b.v;
        INSERT INTO differences VALUES (t.name,n);
    END LOOP;
END $$;
SELECT kind,sum(n) FROM differences GROUP BY kind HAVING sum(n)>0 ORDER BY kind;
ROLLBACK;
SQL
    ) || return 1
    if [[ -n $differences ]]; then
        printf '%s\n' "$differences" >&2
        return 1
    fi
}
