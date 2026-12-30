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

complete_database na 3 ||
    fail 'Cannot verify a complete NerveAgents database. Check Compose, PostgreSQL and the migration version.'

backup_database na "$target"
printf 'Backup complete. Keep this file private and store a copy outside the host.\n'
