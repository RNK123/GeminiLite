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

# Ferme proprement une instance existante avant mise à jour
BIN_PATH="${HOME}/.local/bin/gemini-lite"
WAS_RUNNING=0
if [[ -x "$BIN_PATH" ]]; then
    if pgrep -f 'gemini\.google\.com/app' >/dev/null 2>&1; then
        WAS_RUNNING=1
        echo "==> Fermeture de l'instance GeminiLite en cours..."
        "$BIN_PATH" --close >/dev/null 2>&1 || true
        sleep 0.3
    fi
fi

echo "==> Compilation et installation de GeminiLite..."
make install

case ":${PATH}:" in
    *":${HOME}/.local/bin:"*) ;;
    *)
        echo "Note : ajoutez ~/.local/bin à votre PATH pour lancer 'gemini-lite' depuis n'importe quel terminal."
        ;;
esac

echo "==> GeminiLite est installé et prêt !"

if [[ "${1:-}" == "--launch" ]] || (( WAS_RUNNING == 1 )); then
    echo "==> Relance de GeminiLite..."
    nohup "$BIN_PATH" >/dev/null 2>&1 &
fi
