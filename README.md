<p align="center">
  <img src="assets/logo.svg" alt="GeminiLite logo" width="112" height="112">
</p>

<h1 align="center">GeminiLite 3.0 (Rust + Helium)</h1>

<p align="center">
  <a href="https://github.com/RNK123/GeminiLite/actions/workflows/ci.yml"><img src="https://github.com/RNK123/GeminiLite/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/RNK123/GeminiLite/releases/latest"><img src="https://img.shields.io/github/v/release/RNK123/GeminiLite" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
</p>

Client dédié ultra-léger et réactif pour **Google Gemini** (`https://gemini.google.com/app`), écrit en **Rust** (zéro dépendance externe) et propulsé directement par **Helium** (`/opt/helium-browser-bin/helium`) sur **CachyOS + KDE Plasma 6 Wayland**.

## Architecture

- **Lancement à froid ultra-rapide (`execve` direct + cache NVMe/V8 persistant + profil isolé par défaut)** :
  - Remplace directement le processus par `/opt/helium-browser-bin/helium` via POSIX `execve` (`src/helium.rs`, sans `fork()` ni wrapper bash/`readlink`/`cat`, avec repli automatique sur `helium-browser` / `helium-wrapper`) en lisant et fusionnant nativement `helium-browser-flags.conf` (zéro doublon de flags).
  - Utilise par défaut un profil dédié sur système de fichiers natif (`~/.local/share/gemini-lite/profile`, sans surcoût `fuse-overlayfs` ni extensions tierces) avec cache HTTP/JS et **V8 `Code Cache` persistants** sur NVMe (`--disk-cache-size=268435456`, 256 Mo, conservés en page cache RAM et entre redémarrages), chargeant **uniquement** l'extension GeminiLite (`--load-extension` + `--disable-extensions-except`), et désactivant `SpareRendererForSitePerProcess` (~80 Mo de processus renderer inactif économisés en mode `--app`) ainsi que les composants navigateur inutiles vérifiés sur Chromium 158.
  - Désactive automatiquement et atomiquement en une seule passe JSON (`src/prefs.rs`, avec auto-réparation des verrous `SingletonLock` orphelins) les extensions intégrées `uBlock Origin` et `extstore_fixups` (évite 52 Mo de stockage + `webRequestBlocking` synchrone), désactive le gel d'onglet Memory Saver d'Helium dans `Local State` (`performance_tuning.high_efficiency_mode.state: 0` + `InfiniteTabsFreezing` désactivé + timers d'arrière-plan préservés lors de `Meta+G`), neutralise le bruit anti-empreinte Helium (`helium.noise.enabled: false` + flags `HeliumNoise*`) et débloque les cookies inter-domaines Google (`profile.cookie_controls_mode: 0` + `ForceThirdPartyCookieBlocking`) afin d'empêcher définitivement l'erreur BotGuard/WAA/`RotateCookies` `(1211)` dès le 1er essai, tout en rétablissant la prédiction réseau DNS/TLS (`net.network_prediction_options: 0`).
  - Lors du premier lancement, connectez-vous une fois à votre compte Google dans ce profil dédié ; la session reste ensuite persistante. Pour utiliser ponctuellement votre profil Helium principal, passez `--shared-profile` (ou `--window` pour ouvrir sans `--app=`).
- **Lanceur Rust natif (~380 Ko, zéro crate externe)** : dialogue directement avec KWin 6 sur la socket Unix D-Bus (`src/dbus.rs`, `src/kwin.rs`) avec lecture bufferisée, pipelining SASL `BEGIN`+`Hello` et `unloadScript` fire-and-forget sans sous-processus ni temporisation fixe (~1 ms pour `focus` / `--toggle` / `--close`, compatible mode `--app=` et `--window`).
- **Fluidité 180 Hz & Wayland natif** : sélectionne directement `--ozone-platform=wayland` lorsque `$WAYLAND_DISPLAY` est actif (sans sonde X11/Wayland, tout en respectant un choix explicite dans `helium-browser-flags.conf`), avec ANGLE `gl-egl` par défaut (`--use-gl=angle --use-angle=gl-egl`, évite le surcoût RAM/init Vulkan sur une SPA texte ; `--gpu-backend=vulkan` disponible en option), `--enable-gpu-rasterization` et `--enable-zero-copy`.
- **Extension MV3 « Interface épurée » (v3.9.0, 100 % monde isolé, service worker auto-suspendu)** :
  - `rules.json` + `perf.js` : 9 règles DNR séquentielles (`1..9`, ciblant uniquement les domaines publicitaires/analytics tiers et widgets feedback avec `excludedResourceTypes: ["main_frame"]`, sans jamais bloquer `scone-pa`, `gen_204`, `ogs.google.com` ou `BardChatUi`) + synchronisation `gl-raw-ui` ultra-légère à `document_start` dans le monde isolé (**zéro** script dans `"world": "MAIN"`, **zéro** altération de `fetch`/`matchMedia`/`BarProp`, préservant 100 % des vérifications `[native code]` de BotGuard/WAA et des endpoints `waa-pa`, `jnn-pa`, `signaler-pa`, `accounts.google.com` et `RotateCookies`).
  - `clean.css` + `clean.js` + `links.js` + `background.js` : règles CSS consolidées via `:is(...)` (-45 % de sélecteurs Blink, **0 règle** dans `universal_rules_`), suppression des flous GPU (`input-gradient`, `perlin-bg`, `backdrop-filter`) et `content-visibility: auto` sur les tours hors écran, classification DOM mémoïsée (**0 `MutationRecord`** texte pendant le streaming de tokens), ouverture des liens externes dans le navigateur par défaut via hôte natif (`com.geminilite.opener`) avec listeners `chrome.tabs` détachés au repos.

## Installation et mise à jour (CachyOS / Arch)

Une seule commande suffit pour installer (prérequis + compilation + raccourci) ou mettre à jour une installation existante :

```bash
./install.sh
```

Pour désinstaller : `./install.sh --uninstall` (ou `make uninstall`).

`./install.sh` (via `make install`) installe le binaire (`~/.local/bin/gemini-lite`), l'extension (`~/.local/share/gemini-lite/extension`), l'icône, l'entrée `.desktop` (avec votre `$HOME`) et configure `~/.config/helium-browser-flags.conf` de manière idempotente.

## Commandes CLI

- `gemini-lite` : focus la fenêtre existante ou lance Gemini (profil isolé ultra-léger par défaut)
- `gemini-lite --toggle` : afficher ou masquer la fenêtre existante (ou lancer Gemini)
- `gemini-lite --new-chat` : ouvrir une nouvelle fenêtre / conversation
- `gemini-lite --shared-profile` : lancer avec le profil Helium partagé principal (composable avec `--toggle` / `--new-chat`)
- `gemini-lite --isolated` (ou `--clean-profile`) : alias explicite du mode isolé par défaut (rétrocompatibilité)
- `gemini-lite --gpu-backend=gl|vulkan` : forcer le backend ANGLE sur Wayland (`gl-egl` par défaut, ou `vulkan`)
- `gemini-lite --close` (ou `--quit`) : fermer la fenêtre Gemini existante
- `gemini-lite --extension-path` : afficher le chemin de l'extension
- `gemini-lite --version` / `--help` : version et aide

## Raccourci global KDE Plasma

Dans **Configuration du système → Raccourcis → Ajouter une commande**, ajoutez `~/.local/bin/gemini-lite --toggle` et associez-le par exemple à `Meta+G`.

## Développement & Tests

```bash
# Compiler le binaire release Rust (zéro dépendance)
make

# Lancer les tests Rust + suite de tests de l'extension MV3
make test
node --test tests/anti1211-and-hub.test.mjs

# Vérification clippy + syntaxe JS/JSON
make check
```

## Licence

[MIT](LICENSE)
