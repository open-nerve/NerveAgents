#!/usr/bin/env bash
# 在旧容器仍运行时取其实际网页。索引里没有列出首次进入会话才加载的文件。
set -euo pipefail
umask 077
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 1 && $1 == /* && $1 != / ]] || fail 'Usage: save-web.sh NEW_ABSOLUTE_DIRECTORY'
deploy=$(cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=/dev/null
source "$deploy/database.sh" 2>/dev/null || fail 'Cannot load database.sh.'
mkdir -m 700 -- "$1" 2>/dev/null || fail 'Use an empty location outside the deployment source tree.'
out=$1/web
bad='Cannot verify the previous web build. Keep the old server running. Retry in a new directory.'
# 先确认正在用的旧安装包，在容器内算摘要。只复制公开的静态文件。
# 在容器中展开命令替换。
# shellcheck disable=SC2016
compose exec -T server sh -ec '
    test "$(tar -xOzf /app/edge/package.tgz RELEASE)" = 0.1.0
    cd /app/web
    sha256sum index.html assets/*.js assets/*.css
' >"$1/inventory" 2>/dev/null || fail "$bad"
mkdir -- "$out"
compose cp server:/app/web/. "$out" >/dev/null 2>&1 || fail "$bad"
[[ -d $out/assets && ! -L $out/assets && ! -e $out/SHA256SUMS && ! -L $out/SHA256SUMS ]] || fail "$bad"
[[ -z $(find "$out" ! -type d \( ! -type f -o -links +1 \) -print -quit) ]] || fail "$bad"
(cd "$out"; sha256sum index.html assets/*.js assets/*.css | LC_ALL=C sort) >"$1/exported" 2>/dev/null ||
    fail "$bad"
LC_ALL=C sort "$1/inventory" | cmp -s - "$1/exported" || fail "$bad"
mv -- "$1/exported" "$out/SHA256SUMS"
chmod 755 "$out" "$out/assets"
chmod 644 "$out/index.html" "$out/SHA256SUMS" "$out"/assets/*.js "$out"/assets/*.css
printf 'Verified the previous web build. Mount the web subdirectory read-only during the transition.\n'
