#!/bin/sh
# Run the last line only after the complete script has arrived.
set -eu
umask 077
unset TAR_OPTIONS GZIP

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

download() {
    status=$(curl --disable --globoff --silent --fail --max-time 120 --max-filesize "$2" \
        --output "$temp/$1" --write-out '%{http_code}' "$center/edge/$1" 2>/dev/null) &&
        [ "$status" = 200 ] || fail "Cannot download $1. Check the server address and connection."
}

unpack() {
    # Accept only the ordinary files and directories produced by the Linux packer.
    LC_ALL=C tar --numeric-owner --quoting-style=escape -tzvf "$temp/package.tgz" > "$temp/list" &&
        LC_ALL=C awk '
            !/^[-d]/ || NF != 6 || $3 !~ /^[0-9]+$/ || $6 !~ /^[a-zA-Z0-9@_+.-][a-zA-Z0-9@_+.\/-]*$/ {exit 1}
            $6 ~ /(^|\/)\.\.(\/|$)/ || NR > 4096 {exit 1}
            {size += $3; if (size > 268435456) exit 1}
        ' "$temp/list" &&
        mkdir "$temp/package" &&
        tar --keep-old-files --no-same-owner --no-same-permissions -xzf "$temp/package.tgz" -C "$temp/package" || return 1
    for file in dist/cli.js dist/checkdir-child.js node_modules/@agentclientprotocol/codex-acp/dist/index.js; do
        [ -f "$temp/package/$file" ] && [ -s "$temp/package/$file" ] || return 1
    done
}

install() {
    [ "$(uname -s)" = Linux ] &&
        [ "$(node -p 'parseInt(process.versions.node,10)' 2>/dev/null)" -ge 22 ] 2>/dev/null ||
        fail 'Install Node.js 22 or later on Linux first.'
    command -v codex >/dev/null 2>&1 || fail 'Install Codex CLI and sign in before installing.'
    for tool in curl mktemp tar gzip sha256sum cmp awk; do
        command -v "$tool" >/dev/null 2>&1 || fail "Install $tool before continuing."
    done

    usage='Invalid arguments. Use --server=URL --code=CODE [--insecure].'
    server='' code='' insecure=false
    for arg do
        case "$arg" in
            --server=?*) [ -z "$server" ] || fail "$usage"; server=${arg#--server=} ;;
            --code=?*) [ -z "$code" ] || fail "$usage"; code=${arg#--code=} ;;
            --insecure) [ "$insecure" = false ] || fail "$usage"; insecure=true ;;
            *) fail "$usage" ;;
        esac
    done
    [ -n "$server" ] && [ -n "$code" ] || fail "$usage"
    center=$(node -e '
        try {
            const s = process.argv[1], url = new URL(s)
            if (!/^https?:\/\//i.test(s) || /[\\\s?#]/.test(s) || url.username || url.password ||
                (url.protocol !== "https:" && process.argv[2] !== "true")) process.exit(1)
            process.stdout.write(url.origin + url.pathname.replace(/\/+$/, ""))
        } catch { process.exit(1) }
    ' -- "$server" "$insecure" 2>/dev/null) ||
        fail 'Use an HTTPS server address. HTTP requires --insecure.'

    temp=$(mktemp -d 2>/dev/null) || fail 'Cannot create a private download directory.'
    trap 'rm -rf -- "$temp" 2>/dev/null' EXIT
    trap 'exit 1' HUP INT TERM
    download package.sha256 65
    download package.tgz 67108864
    actual=$(sha256sum < "$temp/package.tgz" 2>/dev/null) || fail 'Cannot verify the package.'
    printf '%s\n' "${actual%% *}" | cmp -s - "$temp/package.sha256" ||
        fail 'Package checksum mismatch. Retry after the center finishes upgrading.'
    unpack 2>/dev/null || fail 'Invalid or incomplete edge package. Check the center and disk space.'

    cli=$temp/package/dist/cli.js
    node "$cli" enroll "$@"
    # Show a copyable command without expanding personal paths here.
    # shellcheck disable=SC2016
    printf '%s\n' 'To use nerveagents-edge in this shell, run:' \
        'export PATH="${NERVEAGENTS_HOME:-$HOME/.nerveagents}/bin:$PATH"'
    node "$cli" install-service ||
        fail 'Enrollment is saved. Fix the service issue and run nerveagents-edge install-service.'
}

install "$@"
