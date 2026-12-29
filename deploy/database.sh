#!/usr/bin/env bash
# 两个运维脚本共用同一套 Compose 选择和数据库校验。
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
complete_database() {
    local product
    product=$(sql "$1" "SELECT value FROM public.schema_info
        WHERE key='product' AND EXISTS (SELECT FROM public.account WHERE id=1)
        AND (SELECT max(version_id) FROM public.goose_db_version WHERE is_applied) = 2
        AND NOT EXISTS (
            SELECT FROM unnest(ARRAY[
                'goose_db_version','schema_info','account','web_session','enroll_code','machine',
                'project','session','turn','record','approval','command','idempotency_key','session_tombstone'
            ]) required(name)
            WHERE NOT EXISTS (
                SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
                    AND relname=required.name AND relkind='r' AND relpersistence='p'
            )
        )") || return 1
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
    product=$(sql na "SELECT value FROM public.schema_info WHERE key='product'") || return 1
    [[ $product == nerveagents ]]
}
