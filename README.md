<p align="center">
  <img src="assets/logo.svg" alt="GeminiLite logo" width="112" height="112">
</p>

<h1 align="center">GeminiLite</h1>

<p align="center">
  <a href="https://github.com/RNK123/GeminiLite/actions/workflows/ci.yml"><img src="https://github.com/RNK123/GeminiLite/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/RNK123/GeminiLite/releases/latest"><img src="https://img.shields.io/github/v/release/RNK123/GeminiLite" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
</p>

Client desktop ultra-léger pour **Google Gemini**, écrit en **Rust** (zéro dépendance) et propulsé par **Helium** sur **CachyOS / KDE Plasma 6 Wayland**.

## Points clés

- **Démarrage rapide** : `execve` direct sur Helium avec profil isolé dédié et session persistante (connexion Google unique au premier lancement).
- **Intégration KWin 6 native** : focus, bascule et fermeture de fenêtre en ~1 ms via D-Bus.
- **Wayland natif** : accélération GPU (`gl-egl` par défaut, `vulkan` en option).
- **Extension MV3 intégrée** : interface épurée, effets GPU lourds désactivés et ouverture des liens externes dans le navigateur par défaut.

## Installation (CachyOS / Arch)

```bash
./install.sh
```

Désinstallation : `./install.sh --uninstall`.

## Utilisation

```bash
gemini-lite                         # Focus ou lance Gemini (profil isolé)
gemini-lite --toggle                # Afficher / masquer la fenêtre
gemini-lite --new-chat              # Ouvrir une nouvelle conversation
gemini-lite --shared-profile        # Utiliser le profil Helium principal
gemini-lite --gpu-backend=vulkan    # Forcer ANGLE Vulkan (gl par défaut)
gemini-lite --close                 # Fermer la fenêtre
```

**Raccourci KDE Plasma** : *Configuration du système → Raccourcis → Ajouter une commande* → `~/.local/bin/gemini-lite --toggle` (ex. `Meta+G`).

## Développement

```bash
make          # Compiler le binaire release
make test     # Tests Rust + extension MV3
make check    # Clippy + syntaxe JS/JSON
```

## Licence

[MIT](LICENSE)
