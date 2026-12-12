# GeminiLite 3.0 (Rust + Helium)

Client dédié ultra-léger et réactif pour **Google Gemini** (`https://gemini.google.com/app`), écrit en **Rust** (zéro dépendance externe) et propulsé directement par **Helium** (`/opt/helium-browser-bin/helium`) sur **CachyOS + KDE Plasma 6 Wayland**.

## Architecture

- **Lancement à froid ultra-rapide (`execve` direct + cache NVMe/V8 persistant + profil isolé par défaut)** :
  - Remplace directement le processus par `/opt/helium-browser-bin/helium` via POSIX `execve` (`src/helium.rs`, sans `fork()` ni wrapper bash/`readlink`/`cat`, avec repli automatique sur `helium-browser` / `helium-wrapper`) en lisant et fusionnant nativement `helium-browser-flags.conf` (zéro doublon de flags).
  - Utilise par défaut un profil dédié sur système de fichiers natif (`~/.local/share/gemini-lite/profile`, sans surcoût `fuse-overlayfs` ni extensions tierces) avec cache HTTP/JS et **V8 `Code Cache` persistants** sur NVMe (`--disk-cache-size=268435456`, 256 Mo, conservés en page cache RAM et entre redémarrages), chargeant **uniquement** l'extension GeminiLite (`--load-extension` + `--disable-extensions-except`), et désactivant `SpareRendererForSitePerProcess` (~80 Mo de processus renderer inactif économisés en mode `--app`) ainsi que les composants navigateur inutiles vérifiés sur Chromium 158.
  - Désactive automatiquement et atomiquement en une seule passe JSON (`src/prefs.rs`, hors verrou `SingletonLock`) l'extension composant intégrée `uBlock Origin` dans le profil isolé (évite 52 Mo de stockage + le `webRequestBlocking` synchrone sur les ressources de Gemini et rétablit la prédiction réseau DNS/TLS `network_prediction_options: 0`), tout en conservant le chiffrement des cookies via le trousseau KDE.
  - Lors du premier lancement, connectez-vous une fois à votre compte Google dans ce profil dédié ; la session reste ensuite persistante. Pour utiliser ponctuellement votre profil Helium principal, passez `--shared-profile`.
- **Lanceur Rust natif (~380 Ko, zéro crate externe)** : dialogue directement avec KWin 6 sur la socket Unix D-Bus (`src/dbus.rs`, `src/kwin.rs`) avec lecture bufferisée, pipelining SASL `BEGIN`+`Hello` et `unloadScript` fire-and-forget sans sous-processus ni temporisation fixe (~1 ms pour `focus` / `--toggle` / `--close`), avec repli automatique sur `dbus-send` / `qdbus6`.
- **Fluidité 180 Hz & Wayland natif** : sélectionne directement `--ozone-platform=wayland` lorsque `$WAYLAND_DISPLAY` est actif (sans sonde X11/Wayland, tout en respectant un choix explicite dans `helium-browser-flags.conf`), avec RADV Vulkan (`Vulkan,DefaultANGLEVulkan,VulkanFromANGLE`), `--enable-gpu-rasterization` et `--enable-zero-copy`.
- **Extension MV3 « Interface épurée » (v3.7.0, zéro service worker)** :
  - `rules.json` + `perf.js` : 20 règles DNR (18 domaines consolidés dans une table `requestDomains` + 19 filtres de chemin, dont `support.google.com/inapp/`, sans doublon) + court-circuitage MAIN-world avec fast-paths O(1) sur les origines Gemini/gstatic/fonts/avatars (`Clearcut` 24 h sleeper incluant `www.google.com/log`, `fetch` 204 `null`-body conforme WHATWG, `XHR` durci avec `origAbort`/`responseURL`/`responseType` et `TextEncoder` mis en cache, `clienttracing-pa`, `scone-pa`, `jserror`, bridge `primes-tracing` des islands, `PerformanceObserver`/`ReportingObserver`, fast-path JS `prefers-reduced-motion: reduce` sans perturber la requête nue Angular Material, déclenchement instantané du bouton sidebar dès `pointerdown` sans double-toggle tout en préservant l'animation native chorégraphiée `300 ms`, `preconnect` aligné CORS/no-cors vers `gemini/www/fonts.gstatic.com`), sans toucher aux endpoints critiques ni au probe de connectivité `www.gstatic.com/generate_204`.
  - `clean.css` + `clean.js` : interface épurée sans FOUC (dont menu Paramètres, barre latérale épurée et contraste `.glass-menu` 100 % opaque en Dark & Light), **0 règle** dans `universal_rules_` Blink, suppression des flous GPU (`input-gradient`, `perlin-bg`, `backdrop-filter`) et transitions layout (`transition-duration: 1ms` partout où `transitionend`/`animationend` est écouté), animation native chorégraphiée `300 ms` de la barre latérale intacte (gel DOM `340 ms` pendant la transition), classification d'ancêtres mémoïsée par batch + skip direct du scroller chat/turns et des tooltips overlay (**0 `MutationRecord`** texte pendant le streaming de tokens et la frappe), protection des routes `/app/`, `/notebook/`, `/project/`, `/gem/` et des projets nommés `Activité`/`Code`/`Images`, `Ctrl+Shift+U` bascule l'interface brute/épurée à tout moment.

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
- `gemini-lite --close` (ou `--quit`) : fermer la fenêtre Gemini existante
- `gemini-lite --extension-path` : afficher le chemin de l'extension
- `gemini-lite --version` / `--help` : version et aide

## Raccourci global KDE Plasma

Dans **Configuration du système → Raccourcis → Ajouter une commande**, ajoutez `~/.local/bin/gemini-lite --toggle` et associez-le par exemple à `Meta+G`.
