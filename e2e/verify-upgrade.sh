#!/usr/bin/env bash
# 在 build-e2e 清理输出前验证原件。摘要文件只作比较，不把里面的路径当作读取指令。
set -euo pipefail
umask 077
fail() { printf 'Upgrade check: %s\n' "$1" >&2; exit 1; }
[[ $# -eq 0 || ($# -eq 1 && $1 == --pair) ]] || fail 'unexpected arguments'
[[ -n ${OLD_BUILD_DIR:-} ]] || fail 'set OLD_BUILD_DIR to the original browser build'
old=$(realpath -e -- "$OLD_BUILD_DIR" 2>/dev/null) || fail 'original build missing'
# pnpm 在 e2e 子目录启动测试，相对路径可能让校验和实际执行指向不同文件。
[[ ${OLD_BUILD_DIR%/} == "$old" ]] || fail 'use the absolute physical path of the original build'
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
new="$root/e2e/dist/browser"
[[ $old != "$root" && $old != "$root/"* && $root != "$old/"* ]] || fail 'build roots overlap'
# build-e2e 会先清空 web 输出，build-sync 还会覆盖同级二进制和 edge/dist。
# 只校验 browser 本身拦不住 web 指向旧包，或 install.sh 链接到其他文件。
safe_tree() {
    local invalid
    [[ -d $1 && ! -L $1 ]] || return 1
    invalid=$(find "$1" ! -type d \( ! -type f -o -links +1 \) -printf x -quit 2>/dev/null) || return 1
    [[ -z $invalid ]]
}
for path in "$root"/{web,edge,e2e,server}; do
    [[ -d $path && ! -L $path ]] || fail 'unsafe build output'
done
for path in "$root"/{e2e,edge}/dist; do
    if [[ -e $path || -L $path ]]; then safe_tree "$path" || fail 'unsafe build output'; fi
done
source_root=$(realpath -e -- "$old/../../..")
[[ $root != "$source_root" && $root != "$source_root/"* && $source_root != "$root/"* ]] || fail 'build roots overlap'
[[ $old == "$source_root/e2e/dist/browser" ]] || fail 'expected the private v0.1 clone'
revision=ba8c642692418145214d3c8f1f90e4b3ea49d257
[[ $(git -C "$source_root" rev-parse --show-toplevel 2>/dev/null) == "$source_root" &&
   $(git -C "$source_root" rev-parse HEAD 2>/dev/null) == "$revision" ]] || fail 'unexpected source revision'
manifest=${OLD_BUILD_MANIFEST:-$(dirname -- "$source_root")/old.sha}
[[ -f $manifest && ! -L $manifest && -s $manifest ]] || fail 'original manifest missing'
manifest=$(realpath -e -- "$manifest" 2>/dev/null) || fail 'original manifest missing'
[[ $manifest != "$root/e2e/dist/"* && $manifest != "$root/edge/dist/"* ]] || fail 'manifest in candidate output'
check_build() {
    local path=$1 version=$2 metadata digest archive
    safe_tree "$path" || fail 'unexpected file or shared data'
    [[ -x $path/nerveagents-server && -s $path/web/index.html && -s $path/edge/install.sh &&
       -s $path/edge/package.sha256 && -s $path/edge/package.tgz ]] || fail 'incomplete build'
    metadata=$(go version -m "$path/nerveagents-server" 2>/dev/null) || fail 'invalid center binary'
    [[ $metadata == *"main.version=$version\""* ]] || fail 'wrong center version'
    if [[ $path == "$old" ]]; then
        [[ $metadata == *"vcs.revision=$revision"* && $metadata == *'vcs.modified=false'* ]] || fail 'unexpected center source'
        (cd "$old"; find . -type f -print0 | sort -z | xargs -0 sha256sum) | cmp -s -- "$manifest" - ||
            fail 'original files differ from the private manifest'
    fi
    archive="$path/edge/package.tgz"
    digest=$(sha256sum -- "$archive")
    [[ ${digest%% *} == "$(cat "$path/edge/package.sha256")" ]] || fail 'edge package checksum mismatch'
    [[ $(tar -xOzf "$archive" RELEASE 2>/dev/null) == "$version" ]] || fail 'wrong edge version'
}
check_build "$old" 0.1.0
if [[ $# -eq 1 ]]; then check_build "$new" 0.1.1; fi
