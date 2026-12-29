#!/usr/bin/env bash
# pg_dump 的一致性快照允许中心继续写入。外层 gzip 让恢复端也能检查截断。
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 1 && -n $1 ]] || fail 'Usage: backup.sh FILE'
target=$1
[[ ! -e $target && ! -L $target ]] || fail 'Destination exists. Nothing was overwritten. Choose a new file.'
deploy=$(cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=/dev/null
source "$deploy/database.sh" 2>/dev/null || fail 'Cannot load database.sh. Use the complete deployment scripts.'

complete_database na ||
    fail 'Cannot verify a complete NerveAgents database. Check Compose, PostgreSQL and the migration version.'

# 在目标目录创建私有文件。最后一次性建立新文件名，不能盖掉并发创建的文件。
part=$(mktemp -- "$(dirname -- "$target")/.na-backup.XXXXXXXXXX" 2>/dev/null) ||
    fail 'Cannot create a private backup. Check directory permissions and free space.'
trap 'rm -f -- "$part" 2>/dev/null' EXIT
trap 'exit 1' INT TERM HUP

if ! { compose exec -T postgres pg_dump -U na -d na -Fc --compress=none --no-owner --no-privileges |
        gzip -n >"$part"; } 2>/dev/null; then
    fail 'Backup failed. No backup was delivered. Check Compose settings, PostgreSQL and available disk space.'
fi
sync -d -- "$part" 2>/dev/null ||
    fail 'Cannot flush backup data. No file was delivered. Check free space on the destination.'
ln -T -- "$part" "$target" 2>/dev/null ||
    fail 'Cannot publish the backup. Check free space and use a new file on a filesystem supporting hard links.'
printf 'Backup complete. Keep this file private and store a copy outside the host.\n'
