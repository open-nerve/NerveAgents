#!/usr/bin/env bash
# 用独立项目、无网络的 PostgreSQL 和可计数启停的测试服务，不碰本机部署。
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
fail() { printf 'Test failed: %s\n' "$1" >&2; exit 1; }
[[ -x "$root/deploy/backup.sh" && -x "$root/deploy/restore.sh" ]] || fail 'missing scripts'
tmp=$(mktemp -d)
mkdir "$tmp/deploy"
cp "$root/deploy/backup.sh" "$root/deploy/restore.sh" "$root/deploy/database.sh" "$tmp/deploy/"
cd "$tmp"
export COMPOSE_FILE="$tmp/deploy/compose.yaml"
COMPOSE_PROJECT_NAME="na-recovery-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
export COMPOSE_PROJECT_NAME
POSTGRES_PASSWORD=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
export POSTGRES_PASSWORD
cat > "$COMPOSE_FILE" <<'YAML'
services:
  postgres:
    image: postgres:18
    network_mode: none
    environment:
      POSTGRES_USER: na
      POSTGRES_DB: na
      POSTGRES_PASSWORD:
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "na", "-d", "na"]
      interval: 1s
      timeout: 3s
      retries: 30
  server:
    image: postgres:18
    network_mode: none
    entrypoint:
      - sh
      - -ec
      - |
        echo start >>/tmp/starts
        trap 'exit 0' TERM
        sleep infinity &
        wait
    healthcheck:
      test: ["CMD","test","-s","/tmp/starts"]
      interval: 1s
      timeout: 2s
      retries: 20
YAML
cleanup() {
    docker compose down -v >/dev/null 2>&1 || fail 'cannot remove isolated project'
    rm -rf -- "$tmp"
}
trap cleanup EXIT
docker compose up -d --wait --wait-timeout 60 > /dev/null 2>&1 || fail 'starting the test project'
sql() {
    docker compose exec -T postgres psql -X -qAt -U na -v ON_ERROR_STOP=1 -d "$1" "${@:2}"
}
starts() { docker compose exec -T server sh -c 'wc -l </tmp/starts'; }
assert_failure() {
    if "$@" >output 2>&1; then fail 'unexpected success'; fi
    [[ -s output ]] || fail 'missing error message'
    local message
    message=$(<output)
    if [[ $message == *"$tmp"* || $message == *"$POSTGRES_PASSWORD"* || $message == *hidden-data* ]]; then
        fail 'unsafe diagnostics'
    fi
}
assert_failure ./deploy/backup.sh empty.gz
[[ ! -e empty.gz ]] || fail 'empty backup was published'
for file in "$root"/server/internal/db/migrations/*.sql; do sql na <"$file"; done
sql na <<'SQL'
CREATE TABLE goose_db_version(version_id bigint, is_applied bool);
INSERT INTO goose_db_version VALUES(2,true);
INSERT INTO account VALUES(1, gen_random_uuid()::text, now());
CREATE TABLE sample(id int primary key, content text);
INSERT INTO sample SELECT i, repeat(gen_random_uuid()::text,5) FROM generate_series(1,1500) i;
SQL
check="SELECT md5(string_agg(content, ',' ORDER BY id)) FROM sample"
original=$(sql na -c "$check")
backup='测试 backup.gz'
assert_failure ./deploy/backup.sh
assert_failure ./deploy/backup.sh absent/hidden-data
ln -s absent unsafe
assert_failure ./deploy/backup.sh unsafe
[[ ! -e absent && -L unsafe ]] || fail 'followed a symbolic link'
( unset COMPOSE_FILE; ./deploy/backup.sh "$backup" ) >output
[[ $(stat -c '%a' "$backup") == 600 ]] || fail 'permissions'
digest=$(sha256sum <"$backup")
assert_failure ./deploy/backup.sh "$backup"
[[ $(sha256sum <"$backup") == "$digest" ]] || fail 'overwrote a backup'
# 能还原的归档未必是本版需要的完整数据库，源库和恢复端都要拒绝。
reject_incomplete() {
    assert_failure ./deploy/backup.sh incomplete.gz
    [[ ! -e incomplete.gz ]] || fail 'incomplete backup was published'
    docker compose exec -T postgres pg_dump -U na -Fc -d na | gzip -n > incomplete.gz
    assert_failure ./deploy/restore.sh --confirm incomplete.gz
    unlink incomplete.gz
}
sql na -c 'UPDATE goose_db_version SET version_id=3'
reject_incomplete
sql na -c 'UPDATE goose_db_version SET version_id=2; ALTER TABLE web_session RENAME TO other_session'
reject_incomplete
sql na -c "ALTER TABLE other_session RENAME TO web_session; UPDATE schema_info SET value='other' WHERE key='product'"
assert_failure ./deploy/restore.sh --confirm "$backup"
sql na -c "UPDATE schema_info SET value='nerveagents' WHERE key='product'"
assert_failure ./deploy/restore.sh "$backup"
assert_failure ./deploy/restore.sh --confirm missing
docker compose exec -T postgres mkdir /tmp/nerveagents-restore.lock
assert_failure ./deploy/restore.sh --confirm "$backup"
docker compose exec -T postgres rmdir /tmp/nerveagents-restore.lock
head -c -8 "$backup" > broken
assert_failure ./deploy/restore.sh --confirm broken
printf 'hidden-data' | gzip -n > broken
assert_failure ./deploy/restore.sh --confirm broken
docker compose exec -T postgres pg_dump -U na -Fc -d postgres | gzip -n > broken
assert_failure ./deploy/restore.sh --confirm broken
[[ $(starts) == 1 && $(sql na -c "$check") == "$original" ]] || fail 'bad backup changed live data'
# 模拟数据库导出到一半出错、切换事务第二个改名失败和中心启动失败。
mkdir fault
export REAL_DOCKER
REAL_DOCKER=$(command -v docker)
cat >fault/docker <<'FAULT'
#!/usr/bin/env bash
set -eu
case $FAULT:$* in
    dump:*pg_dump*) printf 'partial'; echo 'hidden-data' >&2; exit 1 ;;
    swap:*'RENAME TO na;'*)
        args=()
        for arg do args+=("${arg/RENAME TO na;/RENAME TO postgres;}"); done
        exec "$REAL_DOCKER" "${args[@]}" ;;
    start:*'compose start '*) exit 1 ;;
    running:*'compose stop server'*) exit 0 ;;
    pending:*'RENAME TO na;'*) printf '%s' "${!#}" >pending.sql; exit 1 ;;
    pending:*dropdb*)
        # 查编号时事务还未提交，到清理临时库时才提交。
        "$REAL_DOCKER" compose exec -T postgres psql -X -U na -d postgres -v ON_ERROR_STOP=1 -c "$(<pending.sql)" ;;
    lost:*'RENAME TO na;'*) "$REAL_DOCKER" "$@"; exit 1 ;;
esac
exec "$REAL_DOCKER" "$@"
FAULT
chmod +x fault/docker
fault() { PATH="$tmp/fault:$PATH" FAULT=$1 assert_failure "${@:2}"; }
fault dump ./deploy/backup.sh partial
[[ ! -e partial ]] || fail 'partial backup delivered'
if compgen -G '.na-backup.*' >/dev/null; then fail 'partial backup not removed'; fi
sql na -c "UPDATE sample SET content='new'"
changed=$(sql na -c "$check")
fault running ./deploy/restore.sh --confirm "$backup"
[[ $(sql na -c "$check") == "$changed" && $(starts) == 1 ]] || fail 'switched with a running server'
fault swap ./deploy/restore.sh --confirm "$backup"
[[ $(sql na -c "$check") == "$changed" && $(starts) == 2 ]] || fail 'switch failure changed data or did not restart'
[[ $(sql postgres -c "SELECT count(*) FROM pg_database WHERE datname LIKE 'na_%'") == 0 ]] || fail 'uncommitted restore left a database'
( cd deploy; ./restore.sh --confirm "../$backup" ) >output 2>&1 || fail 'normal restore'
[[ $(sql na -c "$check") == "$original" && $(starts) == 3 ]] || fail 'wrong restored data or server state'
previous=$(sql postgres -c "SELECT datname FROM pg_database WHERE datname LIKE 'na_before_%'")
[[ "$previous" =~ ^na_before_[a-z0-9_]+$ ]] || fail 'invalid rollback database'
grep -q "$previous" output || fail 'no rollback instructions'
[[ $(sql postgres -c "SELECT datallowconn FROM pg_database WHERE datname='$previous'") == f ]] || fail 'old database writable'
docker compose stop server >/dev/null 2>&1
# 严格匹配手册显示的改名事务后再执行，绝不把命令输出当作 shell 脚本。
after=na_after_${previous#na_before_}
undo="BEGIN; ALTER DATABASE na RENAME TO $after; ALTER DATABASE $previous RENAME TO na; ALTER DATABASE na ALLOW_CONNECTIONS true; COMMIT;"
grep -Fq "$undo" output || fail 'missing rollback transaction'
sql postgres -c "$undo"
[[ $(sql na -c "$check") == "$changed" && $(sql "$after" -c "$check") == "$original" ]] || fail 'rollback lost data'
sql na -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE TABLE public.other(id int)' 2>/dev/null
assert_failure ./deploy/restore.sh --confirm "$backup"
sql na -c 'DROP TABLE public.other; CREATE SCHEMA other; CREATE TABLE other.data(id int)'
assert_failure ./deploy/restore.sh --confirm "$backup"
sql na -c 'DROP TABLE other.data'
assert_failure ./deploy/restore.sh --confirm "$backup"
sql na -c 'DROP SCHEMA other; DROP SCHEMA public'
./deploy/restore.sh --confirm "$backup" >output 2>&1
[[ $(sql na -c "$check") == "$original" && -z $(docker compose ps -q --status running server) ]] || fail 'started a stopped server'
docker compose start --wait server >/dev/null 2>&1
sql na -c "UPDATE sample SET content='new'"
fault start ./deploy/restore.sh --confirm "$backup"
[[ $(sql na -c "$check") == "$original" && -z $(docker compose ps -q --status running server) ]] || fail 'failed restart reported wrong result'
grep -q 'na_before_' output || fail 'no recovery after restart failure'
docker compose start --wait server >/dev/null 2>&1
sql na -c "UPDATE sample SET content='new'"
fault lost ./deploy/restore.sh --confirm "$backup"
[[ $(sql na -c "$check") == "$original" && -z $(docker compose ps -q --status running server) ]] || fail 'lost switch response'
grep -q 'na_before_' output || fail 'no recovery after lost response'
docker compose start --wait server >/dev/null 2>&1
sql na -c "UPDATE sample SET content='new'"
fault pending ./deploy/restore.sh --confirm "$backup"
[[ $(sql na -c "$check") == "$original" && -z $(docker compose ps -q --status running server) ]] || fail 'restarted after uncertain cleanup'
grep -q 'Do not start' output || fail 'no warning after uncertain cleanup'
sql postgres -c 'DROP DATABASE na'
./deploy/restore.sh --confirm "$backup" >output 2>&1
[[ $(sql na -c "$check") == "$original" ]] || fail 'missing target database'
printf 'Backup and restore tests passed.\n'
