#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "uninstall" ]]; then
    command -v gemini-lite >/dev/null 2>&1 && gemini-lite --close >/dev/null 2>&1 || true
    make uninstall
    echo "GeminiLite désinstallé."
    exit 0
fi

echo "==> Vérification des prérequis (CachyOS / Arch)..."
MISSING_PACMAN=()
command -v cargo >/dev/null 2>&1 || MISSING_PACMAN+=(rust)
command -v make  >/dev/null 2>&1 || MISSING_PACMAN+=(make)
if (( ${#MISSING_PACMAN[@]} > 0 )); then
    command -v pacman >/dev/null 2>&1 || {
        echo "Erreur : outils manquants (${MISSING_PACMAN[*]}). Installez-les puis relancez ./install.sh." >&2
        exit 1
    }
    echo "==> Installation des outils manquants : ${MISSING_PACMAN[*]}"
    sudo pacman -S --needed --noconfirm "${MISSING_PACMAN[@]}"
fi

if [[ ! -x /opt/helium-browser-bin/helium ]] && ! command -v helium-browser >/dev/null 2>&1; then
    for helper in paru yay; do
        if command -v "$helper" >/dev/null 2>&1; then
            echo "==> Installation de Helium Browser (AUR) via ${helper}..."
            "$helper" -S --needed --noconfirm helium-browser-bin
            break
        fi
    done
    if [[ ! -x /opt/helium-browser-bin/helium ]] && ! command -v helium-browser >/dev/null 2>&1; then
        echo "Erreur : Helium Browser introuvable. Installez 'helium-browser-bin' depuis l'AUR puis relancez ./install.sh." >&2
        exit 1
    fi
fi

CLEAN_CACHE=0
DO_LAUNCH=0
for arg in "$@"; do
    case "$arg" in
        --clean-cache) CLEAN_CACHE=1 ;;
        --launch) DO_LAUNCH=1 ;;
    esac
done

BIN_PATH="${HOME}/.local/bin/gemini-lite"
PROFILE_DIR="${HOME}/.local/share/gemini-lite/profile"
PROFILE_MATCH="--user-data-dir=${PROFILE_DIR}"
WAS_RUNNING=0

wait_exit() {
    for _ in $(seq 1 15); do
        pgrep -f "$PROFILE_MATCH" >/dev/null 2>&1 || return 0
        sleep 0.2
    done
    return 1
}

if pgrep -f "$PROFILE_MATCH" >/dev/null 2>&1; then
    WAS_RUNNING=1
    echo "==> Fermeture de l'instance GeminiLite en cours..."
    [[ -x "$BIN_PATH" ]] && "$BIN_PATH" --close >/dev/null 2>&1 || true
    wait_exit || { pkill -TERM -f "$PROFILE_MATCH" >/dev/null 2>&1 || true; wait_exit; } || {
        pkill -KILL -f "$PROFILE_MATCH" >/dev/null 2>&1 || true
        sleep 0.2
    }
fi

if ! pgrep -f "$PROFILE_MATCH" >/dev/null 2>&1; then
    rm -f "${PROFILE_DIR}/SingletonLock" "${PROFILE_DIR}/SingletonCookie" "${PROFILE_DIR}/SingletonSocket"
fi

# Warm caches are preserved by default; --clean-cache purges them without touching Google Cookies.
if (( CLEAN_CACHE == 1 )) && [[ -d "${PROFILE_DIR}/Default" ]]; then
    echo "==> Purge manuelle des caches (--clean-cache)..."
    rm -rf "${PROFILE_DIR}/Default/Service Worker/CacheStorage" \
           "${PROFILE_DIR}/Default/Service Worker/ScriptCache" \
           "${PROFILE_DIR}/Default/Code Cache/js" \
           "${PROFILE_DIR}/Default/GPUCache"
fi

EXT_VER="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' extension/manifest.json | head -n1)"
echo "==> Compilation et installation de GeminiLite (extension v${EXT_VER:-?})..."
make install

case ":${PATH}:" in
    *":${HOME}/.local/bin:"*) ;;
    *) echo "Note : ajoutez ~/.local/bin à votre PATH pour lancer 'gemini-lite' depuis n'importe quel terminal." ;;
esac

echo "==> GeminiLite (extension v${EXT_VER:-?}) est installé et prêt !"
if (( DO_LAUNCH == 1 || WAS_RUNNING == 1 )); then
    echo "==> Relance de GeminiLite..."
    nohup "$BIN_PATH" >/dev/null 2>&1 &
fi
