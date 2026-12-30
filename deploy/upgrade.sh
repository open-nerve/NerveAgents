#!/usr/bin/env bash
# 从 2 向前迁移，或在已经写入的 3 上制作修复副本。必须事先封住外部入口。
# prepare/repair 只做到核对封存。activate 从写入边界开始，出错也不能再切旧库。
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
usage() {
    fail 'Usage: upgrade.sh {prepare|repair} --offline BACKUP | retry-repair ID BACKUP | activate ID | rollback --no-edge-writes ID | finish-web --old-pages-closed ID'
}
case ${1:-} in
    prepare|repair|retry-repair)
        [[ $# == 3 && -n $3 ]] || usage
        if [[ $1 == retry-repair ]]; then
            [[ $2 =~ ^[0-9a-f]{32}$ ]] || usage
            previous=$2
        else
            [[ $2 == --offline ]] || usage
        fi
        backup=$3
        [[ ! -e $backup && ! -L $backup ]] || fail 'Backup exists. Choose a new destination.'
        version=2
        if [[ $1 != prepare ]]; then version=3; fi ;;
    activate) [[ $# == 2 ]] || usage; id=$2 ;;
    finish-web) [[ $# == 3 && $2 == --old-pages-closed ]] || usage; id=$3 ;;
    rollback) [[ $# == 3 && $2 == --no-edge-writes ]] || usage; id=$3 ;;
    *) usage ;;
esac
deploy=$(cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=/dev/null
source "$deploy/database.sh" 2>/dev/null || fail 'Cannot load database.sh. Use the complete deployment scripts.'

# 与恢复脚本互斥。持久状态独立于业务库和容器，未知结果一律保全停机。
lock=/tmp/nerveagents-restore.lock
pg mkdir -m 700 "$lock" || fail 'Check PostgreSQL and any pending restore before retrying.'
trap 'pg rmdir "$lock" || exit 1' EXIT
trap 'exit 1' INT TERM HUP
durable() {
    local ok
    ok=$(sql "$1" "SELECT current_setting('server_version_num')::int / 10000 = 18
        AND current_setting('fsync')='on' AND current_setting('synchronous_commit')='on'
        AND current_setting('full_page_writes')='on' AND NOT pg_is_in_recovery()") || return 1
    [[ $ok == t ]]
}
durable postgres || fail 'Use writable PostgreSQL 18 with fsync, full_page_writes and synchronous_commit enabled.'
if [[ $1 == prepare || $1 == repair ]]; then
    no_pending_upgrade || fail 'Another upgrade is incomplete. Keep both databases and inspect the upgrade log.'
fi
if [[ $1 == prepare || $1 == repair || $1 == retry-repair ]]; then
    id=$(sql postgres "SELECT replace(gen_random_uuid()::text,'-','')") || fail 'Cannot allocate upgrade ID.'
fi
[[ $id =~ ^[0-9a-f]{32}$ ]] || usage
src=na_source_$id
dst=na_upgrade_$id
halt="Keep the server stopped. Verify database identities and phase in postgres.public.na_upgrade_log for $id."

offline() {
    local service states state
    states=$(compose ps -a --format '{{.Service}} {{.State}}') || return 1
    while read -r service state; do
        if [[ $service == server || $service == proxy ]]; then
            [[ $state == exited || $state == created ]] || return 1
        fi
    done <<<"$states"
}
stop_writers() {
    local states service state
    states=$(compose ps -a --format '{{.Service}} {{.State}}') || return 1
    while read -r service state; do
        case "$service" in
            server|proxy)
                case "$state" in
                    running|restarting) compose stop "$service" >/dev/null || return 1 ;;
                    exited|created) ;;
                    *) return 1 ;;
                esac ;;
        esac
    done <<<"$states"
    offline
}

# 首次核对及启用前均从源库逐行复验。封存后又被改写再封存，两库
# 编号和所有者可能原样不动。复验失败也要封住两库，保留当时的阶段。
compare_and_seal() {
    local phase=$1 condition=true checking=$1
    if [[ $phase == verified ]]; then
        condition='NOT s.datallowconn AND NOT d.datallowconn'
        checking=checking
    fi
    # 中断后，只有记录了 checking 的复核才能从开放核对连接的步骤重做。
    sql postgres "BEGIN;
        $(guard "$phase" "$condition")
        UPDATE public.na_upgrade_log SET phase='$checking' WHERE id='$id';
        ALTER DATABASE $src ALLOW_CONNECTIONS true;
        ALTER DATABASE $dst ALLOW_CONNECTIONS true;
        ALTER DATABASE $src SET default_transaction_read_only=on;
        ALTER DATABASE $dst SET default_transaction_read_only=on;
        $(guard "$checking" 's.datallowconn AND d.datallowconn')
        COMMIT;" >/dev/null || fail "$halt"
    compare_databases "$src" "$dst" "$version" "$checking" ||
        fail "Database comparison failed. $halt"
    sql postgres "BEGIN;
        $(guard "$checking" 'NOT s.datallowconn AND NOT d.datallowconn')
        UPDATE public.na_upgrade_log SET phase='verified' WHERE id='$id';
        COMMIT;" >/dev/null || fail "Cannot confirm verified databases. $halt"
}

# 修复时即使服务器容器已丢失，也要记住原来的旧页过渡期。
# 只有运维人员核实旧页已关闭才能结束，只作用于正在使用的这一库。
if [[ $1 == finish-web ]]; then
    no_pending_upgrade || fail "$halt"
    ended=$(sql postgres "UPDATE public.na_upgrade_log l SET previous_web=false
        FROM pg_database d WHERE d.datname='na' AND d.oid=l.candidate_oid AND d.datdba=l.owner_oid
        AND d.datallowconn AND l.id='$id' AND l.phase='opening' AND l.previous_web RETURNING l.id") &&
        [[ $ended == "$id" ]] || fail 'Check the active database and the previous web transition.'
    printf 'Previous web transition closed. Recreate the server without the previous web mount.\n'
    exit 0
fi

check_web() {
    local mode=check-web
    case "$previous_web" in
        t) mode=check-web-upgrade ;;
        f) ;;
        *) fail "$halt" ;;
    esac
    compose run --rm -T --no-deps -e NA_DATABASE_URL= -e NA_INITIAL_PASSWORD= -e PGPASSWORD= -e NA_REDIS_URL= \
        server "$mode" >/dev/null 2>&1 ||
        fail 'Verify the current build and the previous web mount before switching databases.'
}

if [[ $1 == activate ]]; then
    offline || fail "$halt"
    state=$(sql postgres "SELECT source_version,phase FROM public.na_upgrade_log WHERE id='$id'") &&
        [[ $state =~ ^[23][|](verified|checking)$ ]] || fail "$halt"
    version=${state%|*}
    previous_web=$(sql postgres "SELECT previous_web FROM public.na_upgrade_log WHERE id='$id'") || fail "$halt"
    check_web
    compare_and_seal "${state#*|}"
    # 核对后两库一直禁止连接。改名、可能写入的标记、开放连接一起同步提交。
    sql postgres "BEGIN;
        $(guard verified 'NOT s.datallowconn AND NOT d.datallowconn')
        UPDATE public.na_upgrade_log SET phase='opening' WHERE id='$id';
        ALTER DATABASE $dst RENAME TO na;
        ALTER DATABASE na RESET default_transaction_read_only;
        ALTER DATABASE na ALLOW_CONNECTIONS true;
        DO \$\$ BEGIN
            IF NOT EXISTS (SELECT FROM pg_database d JOIN public.na_upgrade_log l ON d.oid=l.candidate_oid
                WHERE l.id='$id' AND d.datname='na' AND d.datdba=l.owner_oid) THEN
                RAISE EXCEPTION 'candidate changed';
            END IF;
        END \$\$;
        COMMIT;" >/dev/null || fail "Switch result not confirmed. $halt"
    compose up -d --no-deps --wait --wait-timeout 90 server >/dev/null ||
        fail 'New writes are possible. Preserve the selected database and active edge directories for repair.'
    printf 'Server started. Verify logins and machine registrations before reopening external access.\n'
    exit 0
fi

if [[ $1 == rollback ]]; then
    offline || fail "$halt"
    # 操作者另核实所有机器均无新写入。已经启动过、状态未知或修复中的库都不能切旧版。
    phase=$(sql postgres "SELECT phase FROM public.na_upgrade_log WHERE id='$id' AND source_version=2") ||
        fail "$halt"
    case "$phase" in
        verified|checking) version=2; compare_and_seal "$phase"; phase=verified ;;
        frozen)
            # 候选库可能只导入了一部分。只读复核原库，失败也要重新封存。
            no_clients="l.source_version=2 AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE datid IN (s.oid,d.oid))"
            sql postgres "BEGIN;
                $(guard frozen "$no_clients")
                ALTER DATABASE $dst ALLOW_CONNECTIONS false;
                ALTER DATABASE $src SET default_transaction_read_only=on;
                ALTER DATABASE $src ALLOW_CONNECTIONS true;
                $(guard frozen "$no_clients AND s.datallowconn AND NOT d.datallowconn")
                COMMIT;" >/dev/null || fail "$halt"
            inspected=false
            if durable "$src" && complete_database "$src" 2; then inspected=true; fi
            sql postgres "BEGIN;
                ALTER DATABASE $src ALLOW_CONNECTIONS false;
                $(guard frozen 'l.source_version=2 AND NOT s.datallowconn AND NOT d.datallowconn')
                COMMIT;" >/dev/null || fail "$halt"
            $inspected || fail "Cannot verify the original database or its durability. $halt" ;;
        *) fail "$halt" ;;
    esac
    sql postgres "BEGIN;
        $(guard "$phase" "l.source_version=2 AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE datid IN (s.oid,d.oid))")
        ALTER DATABASE $dst ALLOW_CONNECTIONS false;
        ALTER DATABASE $src ALLOW_CONNECTIONS false;
        $(guard "$phase" 'l.source_version=2')
        ALTER DATABASE $src RENAME TO na;
        ALTER DATABASE na RESET default_transaction_read_only;
        ALTER DATABASE na ALLOW_CONNECTIONS true;
        UPDATE public.na_upgrade_log SET phase='rolled_back' WHERE id='$id';
        COMMIT;" >/dev/null || fail "Rollback not confirmed. Do not assume the old database is active. $halt"
    printf 'Previous database selected. Keep external access closed until the matching release has been verified.\n'
    exit 0
fi

source_db=na
replace_failed=
if [[ $1 == retry-repair ]]; then
    # 永远不重用上次导入了一部分的候选库。只接续同一份已冻结的版本 3 来源。
    offline || fail "$halt"
    source_db=na_source_$previous
    retry_guard=$(guard frozen "l.source_version=3 AND NOT EXISTS (SELECT FROM pg_database WHERE datname='na')" "$previous")
    sql postgres "$retry_guard" >/dev/null || fail 'Cannot verify the interrupted repair. Keep all databases stopped.'
    replace_failed="$retry_guard
        ALTER DATABASE na_upgrade_$previous ALLOW_CONNECTIONS false;
        $retry_guard
        UPDATE public.na_upgrade_log SET phase='superseded' WHERE id='$previous';"
else
    { durable na && complete_database na "$version"; } ||
        fail 'Check the complete source database, release and PostgreSQL durability settings before stopping the server.'
fi
src_oid=$(sql postgres "SELECT oid FROM pg_database WHERE datname='$source_db' AND datdba=current_user::regrole") &&
    [[ $src_oid =~ ^[0-9]+$ ]] || fail 'Cannot verify ownership of the source database.'
previous_web=t
if [[ $version == 3 ]]; then
    if [[ $1 == retry-repair ]]; then
        previous_web=$(sql postgres "SELECT previous_web FROM public.na_upgrade_log WHERE id='$previous'") || fail "$halt"
    else
        previous_web=$(needs_previous_web "$src_oid") || fail "$halt"
    fi
fi
check_web
if [[ $1 != retry-repair ]]; then
    stop_writers || fail 'Close external access and stop all servers before retrying.'
fi
dst_oid=$(pg psql -X -qAt -U na -d postgres -v ON_ERROR_STOP=1 \
    -c "CREATE DATABASE $dst TEMPLATE template0" \
    -c "SELECT oid FROM pg_database WHERE datname='$dst' AND datdba=current_user::regrole") &&
    [[ $dst_oid =~ ^[0-9]+$ ]] || fail "Cannot identify new candidate. $halt"

# 改名会拒绝仍有连接的源库。使用专用库名，停服期间任何中心都不能再连到 na。
sql postgres "BEGIN;
    CREATE TABLE IF NOT EXISTS public.na_upgrade_log (
        id text PRIMARY KEY, source_version integer NOT NULL, owner_oid oid NOT NULL,
        source_oid oid NOT NULL, candidate_oid oid NOT NULL UNIQUE, previous_web boolean NOT NULL,
        phase text NOT NULL CHECK (phase IN ('frozen','checking','verified','opening','rolled_back','superseded')),
        created_at timestamptz NOT NULL DEFAULT now(), CHECK (source_oid <> candidate_oid)
    );
    $replace_failed
    ALTER DATABASE $source_db RENAME TO $src;
    ALTER DATABASE $src ALLOW_CONNECTIONS true;
    ALTER DATABASE $src SET default_transaction_read_only=on;
    INSERT INTO public.na_upgrade_log(id,source_version,owner_oid,source_oid,candidate_oid,phase,previous_web)
        VALUES ('$id',$version,current_user::regrole,$src_oid,$dst_oid,'frozen','$previous_web');
    $(guard frozen 's.datallowconn AND d.datallowconn')
    COMMIT;" >/dev/null || fail "Freeze not confirmed. $halt"
if [[ $version == 3 ]]; then
    halt="$halt Retry an interrupted frozen copy with upgrade.sh retry-repair $id NEW_BACKUP."
fi
{ durable "$src" && complete_database "$src" "$version"; } || fail "$halt"
backup_database "$src" "$backup" || fail "$halt"
import_database "$backup" "$dst" "DO \$\$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND oid=$dst_oid
        AND datname='$dst' AND datdba=current_user::regrole) THEN
        RAISE EXCEPTION 'candidate changed';
    END IF;
END \$\$;" 2>/dev/null ||
    fail "Cannot restore the frozen backup. $halt"
complete_database "$dst" "$version" || fail "$halt"

if [[ $version == 2 ]]; then
    sql postgres "BEGIN; ALTER DATABASE $src ALLOW_CONNECTIONS false;
        $(guard frozen 'NOT s.datallowconn AND d.datallowconn') COMMIT;" >/dev/null || fail "$halt"
    compose run --rm -T --no-deps -e NA_SOURCE_OID="$src_oid" -e NA_CANDIDATE_OID="$dst_oid" \
        -e NA_PUBLIC_URL= -e NA_INITIAL_PASSWORD= -e NA_REDIS_URL= \
        -e NA_DATABASE_URL="postgres://na@postgres:5432/$dst?sslmode=disable" server migrate-only >/dev/null ||
        fail "Candidate migration incomplete. $halt"
fi

compare_and_seal frozen
printf 'Both databases sealed. Verify the release and external access restrictions before upgrade.sh activate %s\n' "$id"
