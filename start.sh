#!/bin/sh

case "$0" in
    /*) script=$0 ;;
    *) script=./$0 ;;
esac
project=$(CDPATH= cd -P "$(dirname "$script")" && pwd -P) || exit 1
releases="$project/artifacts/release"
architecture=$(uname -m)

open_app() {
    application=$1
    shift
    if [ "$#" -gt 0 ]; then
        open -a "$application" --args "$@"
    else
        open -a "$application"
    fi
}

case "$(uname -s)" in
    Linux)
        release="$releases/x86_64-unknown-linux-gnu"
        case "$architecture" in
            x86_64|amd64)
                appimage=
                for image in "$release"/Companion_Lab_*_linux-x86_64.AppImage; do
                    [ -f "$image" ] && [ -r "$image" ] || continue
                    if [ -z "$appimage" ] || [ "$image" -nt "$appimage" ]; then
                        appimage=$image
                    fi
                done
                if [ -n "$appimage" ]; then
                    # The AppImage runtime extracts itself without requiring FUSE.
                    if [ -x "$appimage" ]; then
                        APPIMAGE_EXTRACT_AND_RUN=1 exec "$appimage" "$@"
                    fi

                    # A copy keeps the packaged file unchanged on shared filesystems.
                    scratch=$(mktemp -d "${TMPDIR:-/tmp}/companion-lab.XXXXXX") || exit 1
                    staged="$scratch/companion-lab.AppImage"
                    trap 'rm -f "$staged"; rmdir "$scratch"' 0
                    trap 'exit 129' HUP
                    trap 'exit 130' INT
                    trap 'exit 143' TERM
                    cp "$appimage" "$staged" && chmod u+x "$staged" || exit 1
                    APPIMAGE_EXTRACT_AND_RUN=1 "$staged" "$@"
                    exit "$?"
                fi
                ;;
        esac
        if command -v companion-lab >/dev/null 2>&1; then
            exec companion-lab "$@"
        fi

        case "$architecture" in
            x86_64|amd64)
                for package in "$release"/Companion_Lab_*_linux-x86_64.deb; do
                    [ -f "$package" ] || continue
                    printf '%s\n' "Установи готовый пакет DEB через менеджер пакетов: $package" \
                        "После установки снова запусти sh start.sh." >&2
                    exit 1
                done
                printf '%s\n' "Готовой сборки Linux нет в $release." >&2
                ;;
            *)
                printf '%s\n' "Для этой архитектуры готовая сборка Linux отсутствует. В проекте предусмотрен пакет x86_64." >&2
                ;;
        esac
        ;;
    Darwin)
        case "$architecture" in
            arm64|aarch64) release="$releases/aarch64-apple-darwin" ;;
            x86_64) release="$releases/x86_64-apple-darwin" ;;
            *) release="$releases" ;;
        esac
        for application in "$release"/*.app "$project/Companion Lab.app"; do
            [ -f "$application/Contents/Info.plist" ] || continue
            open_app "$application" "$@"
            exit "$?"
        done
        if open_app "Companion Lab" "$@" 2>/dev/null; then
            exit 0
        fi
        printf '%s\n' "Готовое приложение Companion Lab для macOS не найдено." \
            "Если есть образ DMG, перенеси из него Companion Lab.app в «Программы»." >&2
        ;;
    *)
        printf '%s\n' "Для готового Windows-клиента используй start.cmd. Этот сценарий запускает Linux и macOS." >&2
        ;;
esac
exit 1
