#!/bin/sh
# 在测试的私有 HOME 里接管用户服务。收到 enable --now 才允许测试启动安装好的程序。
set -eu
unit=nerveagents-edge.service
file="$XDG_CONFIG_HOME/systemd/user/$unit"
case "${0##*/}:$*" in
    "systemctl:--user show --property=FragmentPath --value $unit")
        if [ -s "$file" ]; then printf '%s\n' "$file"; fi ;;
    "systemctl:--user show --property=DropInPaths --value $unit") ;;
    "systemctl:--user show --property=ActiveState --value $unit")
        if [ -f "$HOME/enable" ]; then echo active; else echo inactive; fi ;;
    "systemctl:--user daemon-reload") test -s "$file" ;;
    "systemctl:--user start $unit")
        test -s "$file"
        : > "$HOME/enable"
        : > "$HOME/restart" ;;
    "systemctl:--user enable --now $unit")
        test -s "$file"
        : > "$HOME/enable" ;;
    "loginctl:enable-linger --no-ask-password "*) ;;
    "loginctl:show-user --property=Linger --value "*) echo yes ;;
    *) exit 1 ;;
esac
