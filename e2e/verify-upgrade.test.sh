#!/usr/bin/env bash
# 预检反例只使用本轮临时目录，不在任一真实构建目录内写入或启动程序。
set -euo pipefail
umask 077
fail() { printf 'Upgrade preflight test: %s\n' "$1" >&2; exit 1; }
dir=$(mktemp -d /tmp/nerveagents-preflight-XXXXXXXX)
trap 'rm -rf -- "$dir"' EXIT
root="$dir/candidate"
mkdir -p "$root"/{web,edge,server,e2e} "$dir/protected"
printf '%s' intact >"$dir/protected/keep"
cp "$(dirname -- "$0")/verify-upgrade.sh" "$root/e2e/"
check() { bash "$root/e2e/verify-upgrade.sh" "$@"; }
reject() {
    local message=$1 diagnostic
    shift
    if diagnostic=$(check "$@" 2>&1); then fail "accepted $message"; fi
    [[ $diagnostic == *"$message"* ]] || fail "did not detect $message"
    [[ $(cat "$dir/protected/keep") == intact ]] || fail 'changed unrelated data'
}
check
for output in e2e/dist/browser/web e2e/dist/browser/edge e2e/dist/browser/edge/install.sh \
    e2e/dist/browser/nerveagents-server e2e/dist/nerveagents-server edge/dist edge/dist/cli.js; do
    mkdir -p "$(dirname "$root/$output")"
    ln -s "$dir/protected" "$root/$output"
    reject 'unsafe build output'
    rm -- "$root/$output"
done
ln "$dir/protected/keep" "$root/e2e/dist/browser/edge/install.sh"
reject 'unsafe build output'
rm -- "$root/e2e/dist/browser/edge/install.sh"
mkfifo "$root/edge/dist/cli.js"
reject 'unsafe build output'
rm -- "$root/edge/dist/cli.js"
OLD_BUILD_DIR='' reject 'set OLD_BUILD_DIR'
OLD_BUILD_DIR="$dir/absent" reject 'original build missing'
ln -s "$OLD_BUILD_DIR" "$dir/alias"
OLD_BUILD_DIR="$dir/alias" reject 'absolute physical path'
OLD_BUILD_DIR="$root/e2e/dist/browser" reject 'build roots overlap'
OLD_BUILD_MANIFEST="$dir/absent" reject 'manifest missing'
OLD_BUILD_MANIFEST="$dir/protected/keep" reject 'differ from the private manifest'
manifest=${OLD_BUILD_MANIFEST:-$(realpath -e -- "$OLD_BUILD_DIR/../../../..")/old.sha}
cp -- "$manifest" "$root/e2e/dist/old.sha"
OLD_BUILD_MANIFEST="$root/e2e/dist/old.sha" reject 'manifest in candidate output'
check
# 仅复制旧版产物到本轮候选副本，确认两套相同版本不会误过。
cp -R "$OLD_BUILD_DIR/." "$root/e2e/dist/browser/"
reject 'wrong center version' --pair
printf 'Upgrade preflight tests passed.\n'
