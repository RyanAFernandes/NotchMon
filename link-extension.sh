#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
uuid="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["uuid"])' "$project_dir/metadata.json")"
extensions_dir="${XDG_DATA_HOME:-$HOME/.local/share}/cinnamon/extensions"
link_path="$extensions_dir/$uuid"

mkdir -p -- "$extensions_dir"

if [ -L "$link_path" ]; then
    current_target="$(readlink -f -- "$link_path" || true)"
    if [ "$current_target" = "$project_dir" ]; then
        printf 'Already linked: %s -> %s\n' "$link_path" "$project_dir"
        exit 0
    fi
    rm -- "$link_path"
elif [ -e "$link_path" ]; then
    printf 'Refusing to replace existing extension directory: %s\n' "$link_path" >&2
    printf 'Move or back it up first, then run this script again.\n' >&2
    exit 1
fi

ln -s -- "$project_dir" "$link_path"
printf 'Linked extension: %s -> %s\n' "$link_path" "$project_dir"
printf 'Saved files are now shared. Reload NotchMon in Cinnamon to apply JavaScript changes already loaded in memory.\n'
