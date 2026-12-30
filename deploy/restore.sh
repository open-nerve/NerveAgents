#!/usr/bin/env bash
# 只恢复受信任的备份。pg_restore 会执行备份里的 SQL。
set -euo pipefail
umask 077

say() { printf '%s\n' "$1" >&2; }
fail() { say "$1"; exit 1; }
[[ $# == 2 && $1 == --confirm && -n $2 ]] ||
    fail 'Usage: restore.sh --confirm FILE. Use a trusted backup only. Changes since the backup will not be in the active database.'
backup=$2
[[ -f $backup && -r $backup && ! -L $backup ]] ||
    fail 'No readable backup. Nothing was changed. Choose a regular file.'
{ gzip -t <"$backup"; } 2>/dev/null ||
    fail 'Invalid or incomplete backup. Nothing was changed. Use another copy.'

deploy=$(cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=/dev/null
source "$deploy/database.sh" 2>/dev/null || fail 'Cannot load database.sh. Use the complete deployment scripts.'
start_server() { compose start --wait --wait-timeout 90 server >/dev/null; }

# 同一套部署里的其他操作者也能看到这把锁。异常断电时先人工查明切换进度。
lock=/tmp/nerveagents-restore.lock
id=$(sql postgres "SELECT replace(gen_random_uuid()::text, '-', '')") ||
    fail 'Cannot reach PostgreSQL. Nothing was changed. Check Compose settings and start postgres.'
[[ $id =~ ^[a-f0-9]{32}$ ]] || fail 'Unexpected PostgreSQL response. Check the deployment.'
stage=na_restore_$id
previous=na_before_$id
discard=na_discard_$id
stage_oid="SELECT oid FROM pg_database WHERE datname='$stage' AND datdba=current_user::regrole"

# 只交接或清理本次新建的临时库。改名已经锁住该库，在同一事务内查编号和所有者。
stage_guard() {
    echo "DO \$\$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_database WHERE datname='$1' AND oid=$oid AND datdba=current_user::regrole) THEN
            RAISE EXCEPTION 'temporary database changed';
        END IF;
    END \$\$;"
}
discard_stage() {
    # DROP DATABASE 不能放进事务。先改成专用清理名并禁止连接，任一步失败都保留现场。
    pg psql -X -qAt -U na -d postgres -v ON_ERROR_STOP=1 \
        -c "BEGIN; SET lock_timeout='10s';
            ALTER DATABASE $stage RENAME TO $discard;
            ALTER DATABASE $discard ALLOW_CONNECTIONS false;
            $(stage_guard "$discard") COMMIT;" \
        -c "DROP DATABASE $discard;" >/dev/null
}

# 备份导入可能很久。同名空库也不能替代操作者确认过的原库。
target_id() {
    local target
    target=$(sql postgres "SELECT oid FROM pg_database WHERE datname='na'") || return 1
    if [[ -n $target ]]; then
        [[ $target =~ ^[0-9]+$ ]] && safe_target || return 1
    fi
    printf '%s' "$target"
}
unchanged() {
    local current
    current=$(target_id) && [[ $current == "$existing" ]]
}
phase=verify
created=false
resume=false
rollback() {
    if [[ -n $previous ]]; then
        say "The original database is $previous. To switch back, run these steps from deploy with the same Compose settings. Stop at the first error."
        say 'docker compose stop server'
        say "docker compose exec -T postgres psql -X -U na -d postgres -v ON_ERROR_STOP=1 -c 'BEGIN; ALTER DATABASE na RENAME TO na_after_$id; ALTER DATABASE $previous RENAME TO na; ALTER DATABASE na ALLOW_CONNECTIONS true; COMMIT;'"
        if $resume; then say 'docker compose start --wait --wait-timeout 90 server'; fi
    else
        say 'There was no original database to switch back to.'
    fi
}
cleanup() {
    local status=$? current
    trap - EXIT INT TERM HUP
    # 可能数据库已经提交改名，但连接在返回结果前中断。按库的编号判断，不能猜。
    if [[ $phase == switching ]]; then
        current=$(sql postgres "SELECT datname FROM pg_database WHERE oid=$oid") || current=
        case "$current" in
            na) phase=switched ;;
            "$stage") phase=original ;;
            *) phase=unknown
                say "Switch result unknown. Do not start the server before checking na, $stage and $previous in PostgreSQL." ;;
        esac
    fi
    if [[ $phase == verify || $phase == original ]]; then
        if $created; then
            # 查库名后仍可能有延迟提交。只有成功删除临时库，才能确认它没有换成 na。
            if ! discard_stage; then
                if [[ $phase == original ]]; then
                    phase=unknown
                    say "Cannot confirm removal of $stage. Do not start the server before checking na, $stage, $discard and $previous in PostgreSQL."
                else
                    say "Cannot confirm removal of temporary database $stage. Check $stage and $discard before retrying."
                fi
            fi
        fi
        if [[ $phase == original ]] && $resume; then
            if unchanged; then
                start_server || say 'Cannot restart the original server. Check Compose logs before starting server.'
            else
                say 'Cannot verify the original database. Do not start the server before checking na.'
            fi
        fi
    elif [[ $phase == switched ]]; then
        # 新库可能已经收到写入。不能假装回退成功，也不能删除新库。
        if $resume; then
            compose stop server >/dev/null || say 'Cannot confirm the server stopped. Stop it before any database change.'
        fi
        say 'The restored database is active, but startup was not confirmed. Check the server logs.'
        rollback
    fi
    pg rmdir "$lock" >/dev/null || { say 'Cannot release the restore lock. Check PostgreSQL before another restore.'; status=1; }
    exit "$status"
}

pg mkdir -m 700 "$lock" ||
    fail 'Cannot lock this deployment. Check PostgreSQL and any running restore before retrying.'
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
no_pending_upgrade || fail 'Database upgrade pending. Keep the server stopped and verify the upgrade state first.'
existing=$(target_id) ||
    fail 'Cannot verify that na is empty or belongs to NerveAgents. Nothing was switched. Check the selected deployment.'
if [[ -z $existing ]]; then
    previous=
else
    previous_web=$(needs_previous_web "$existing") && [[ $previous_web == f ]] ||
        fail 'Check the previous web transition. Use upgrade.sh repair for the current data, or finish-web after all old pages have closed.'
fi

# 创建和取编号在同一连接完成。答复不全时不能凭库名猜测应清理哪一座。
oid=$(pg psql -X -qAt -U na -d postgres -v ON_ERROR_STOP=1 \
    -c "CREATE DATABASE $stage TEMPLATE template0" -c "$stage_oid") &&
    [[ $oid =~ ^[0-9]+$ ]] ||
    fail "Cannot create or identify the temporary database. Check $stage, PostgreSQL permissions and disk space."
created=true

if ! import_database "$backup" "$stage" "$(stage_guard "$stage")" 2>/dev/null; then
    fail 'Restore validation failed. The active database is unchanged. Check the backup, PostgreSQL and free space.'
fi
complete_database "$stage" 3 ||
    fail 'Not a complete and compatible NerveAgents backup. The active database is unchanged. Check the backup and server release.'
restored=$(sql postgres "$stage_oid") && [[ $restored == "$oid" ]] ||
    fail 'Cannot verify the restored database. Nothing was switched. Check PostgreSQL.'

services=$(compose ps -a --format '{{.Service}} {{.State}}') ||
    fail 'Cannot determine whether the server is running. Check Compose before retrying.'
while read -r service state; do
    [[ $service == server ]] || continue
    case "$state" in
        running|restarting) resume=true ;;
        exited|created) ;;
        *) fail 'Cannot safely stop the server. Check its state in Compose before retrying.' ;;
    esac
done <<< "$services"
unchanged || fail 'Cannot verify the original database after importing the backup. Nothing was switched. Check na before retrying.'
phase=original
if $resume; then
    compose stop server >/dev/null ||
        fail 'Cannot stop the server. The active database is unchanged. Check Compose.'
    stopped=$(compose ps -a --format '{{.State}}' server) || stopped=
    [[ $stopped == exited ]] ||
        fail 'Cannot confirm the server stopped. The active database is unchanged. Check Compose.'
fi

# 改名在同一个事务里。其他客户端仍在写入时，PostgreSQL 拒绝改名，不断开别人的连接。
retain=
if [[ -n $previous ]]; then
    # 目标库到这里仍可能被同名替换。在改名事务内核对原库编号，不符就整笔回滚。
    retain="ALTER DATABASE na RENAME TO $previous; ALTER DATABASE $previous ALLOW_CONNECTIONS false;
        DO \$\$ BEGIN
            IF NOT EXISTS (SELECT FROM pg_database WHERE datname='$previous' AND oid=$existing) THEN
                RAISE EXCEPTION 'original database changed';
            END IF;
        END \$\$;"
fi
phase=switching
sql postgres "BEGIN; $retain ALTER DATABASE $stage RENAME TO na; $(stage_guard na) COMMIT;" >/dev/null ||
    fail 'Database switch was not confirmed. Check PostgreSQL and other connections to na.'
phase=switched
if $resume; then
    start_server || fail 'Restored database selected, but the server did not become healthy.'
fi
phase=complete
rollback
if $resume; then
    say 'Restore complete. Restart each edge program and refresh open browser tabs.'
else
    say 'Restore complete. The server was not running. Start it before restarting edges and refreshing browser tabs.'
fi
