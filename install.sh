#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "uninstall" ]]; then
    if command -v gemini-lite >/dev/null 2>&1; then
        gemini-lite --close >/dev/null 2>&1 || true
    fi
    make uninstall
    echo "GeminiLite désinstallé."
    exit 0
fi

echo "==> Vérification des prérequis (CachyOS / Arch)..."

MISSING_PACMAN=()
command -v cargo >/dev/null 2>&1 || MISSING_PACMAN+=(rust)
command -v make  >/dev/null 2>&1 || MISSING_PACMAN+=(make)

if (( ${#MISSING_PACMAN[@]} > 0 )); then
    if command -v pacman >/dev/null 2>&1; then
        echo "==> Installation des outils manquants : ${MISSING_PACMAN[*]}"
        sudo pacman -S --needed --noconfirm "${MISSING_PACMAN[@]}"
    else
        echo "Erreur : outils manquants (${MISSING_PACMAN[*]}). Installez-les puis relancez ./install.sh." >&2
        exit 1
    fi
fi

if [[ ! -x /opt/helium-browser-bin/helium ]] && ! command -v helium-browser >/dev/null 2>&1; then
    if command -v paru >/dev/null 2>&1; then
        echo "==> Installation de Helium Browser (AUR) via paru..."
        paru -S --needed --noconfirm helium-browser-bin
    elif command -v yay >/dev/null 2>&1; then
        echo "==> Installation de Helium Browser (AUR) via yay..."
        yay -S --needed --noconfirm helium-browser-bin
    else
        echo "Erreur : Helium Browser introuvable. Installez 'helium-browser-bin' depuis l'AUR puis relancez ./install.sh." >&2
        exit 1
    fi
fi

# Ferme proprement toute instance GeminiLite existante (y compris processus isolé en arrière-plan)
BIN_PATH="${HOME}/.local/bin/gemini-lite"
PROFILE_DIR="${HOME}/.local/share/gemini-lite/profile"
WAS_RUNNING=0
if pgrep -f "$PROFILE_DIR" >/dev/null 2>&1 || pgrep -f 'gemini\.google\.com/app' >/dev/null 2>&1; then
    WAS_RUNNING=1
    echo "==> Fermeture de l'instance GeminiLite en cours..."
    if [[ -x "$BIN_PATH" ]]; then
        "$BIN_PATH" --close >/dev/null 2>&1 || true
    fi
    for _ in $(seq 1 15); do
        pgrep -f "$PROFILE_DIR" >/dev/null 2>&1 || break
        sleep 0.2
    done
    if pgrep -f "$PROFILE_DIR" >/dev/null 2>&1; then
        pkill -TERM -f "$PROFILE_DIR" >/dev/null 2>&1 || true
        for _ in $(seq 1 15); do
            pgrep -f "$PROFILE_DIR" >/dev/null 2>&1 || break
            sleep 0.2
        done
    fi
    if pgrep -f "$PROFILE_DIR" >/dev/null 2>&1; then
        pkill -KILL -f "$PROFILE_DIR" >/dev/null 2>&1 || true
        sleep 0.2
    fi
fi

# Nettoie tout verrou SingletonLock orphelin laissé par un processus Helium arrêté
if ! pgrep -f "$PROFILE_DIR" >/dev/null 2>&1; then
    rm -f "${PROFILE_DIR}/SingletonLock" \
          "${PROFILE_DIR}/SingletonCookie" \
          "${PROFILE_DIR}/SingletonSocket"
fi

# Purge les caches Service Worker / V8 Code Cache potentiellement corrompus (anti-1211) sans toucher aux Cookies Google
if [[ -d "${PROFILE_DIR}/Default" ]]; then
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
    *)
        echo "Note : ajoutez ~/.local/bin à votre PATH pour lancer 'gemini-lite' depuis n'importe quel terminal."
        ;;
esac

echo "==> GeminiLite (extension v${EXT_VER:-?}) est installé et prêt !"

if [[ "${1:-}" == "--launch" ]] || (( WAS_RUNNING == 1 )); then
    echo "==> Relance de GeminiLite..."
    nohup "$BIN_PATH" >/dev/null 2>&1 &
fi
