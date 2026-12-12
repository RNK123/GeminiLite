# HANDOFF — GeminiLite

## Done
- **Permanent fix for Gemini `BardFrontendService/StreamGenerate` error `(1211)`**:
  - `src/helium.rs`: Disabled Helium's default anti-fingerprinting noise (`HeliumNoise`, `HeliumNoiseCanvas`, `HeliumNoiseAudio`, `HeliumNoiseCpuCores`) and `ForceThirdPartyCookieBlocking` in `ISOLATED_DISABLE_FEATURES` so Google BotGuard/WAA integrity attestation (`waa-pa.clients6.google.com`, `jnn-pa.googleapis.com`) never fails in `--app=` mode.
  - `src/prefs.rs`: Atomically enforces `helium.noise.enabled: false`, `profile.cookie_controls_mode: 0` (unblocks cross-domain Google auth/WAA cookies), `net.network_prediction_options: 0`, and disables built-in `uBlock Origin` & `extstore_fixups` in `Default/Preferences`, plus runs a one-time tainted `Service Worker/{CacheStorage,ScriptCache}` cleanup without touching `Cookies`.
  - `extension/manifest.json` & `extension/perf.js` (`v3.8.0`): Removed `"world": "MAIN"` execution and eliminated all monkey-patching of `window.matchMedia` and `BarProp.prototype.visible` so every V8 built-in passes `Function.prototype.toString()` `[native code]` checks.
  - `preview/lib.mjs` & `preview/server.mjs`: Added mtime-memoized tar.gz bundle caching and 1-click terminal commands (both Full Rust+Extension update and Instant No-Compile Profile+Extension anti-1211 patch).
- **A-to-Z codebase optimizations**:
  - `extension/clean.css`, `clean.js`, `links.js`, `background.js`, `rules.json`: Consolidated `:is(...)` CSS selector chains (-45% rule entries), latched SSR placeholder scan, added zero-allocation charCode URL fast-paths, and normalized sequential DNR rule IDs `1..19` with `excludedResourceTypes: ["main_frame"]`.
  - `src/*.rs`: Zero-allocation Vulkan ICD scan and `< 770` lines in `src/helium.rs`; `--class=gemini-lite` matching in `src/kwin.rs`; fixed-width D-Bus header decoding in `src/dbus.rs`; O(limit) reverse tail scan in `src/diag.rs`; background child reaping in `src/native_host.rs`.

## Current state
- All `src/*.rs` modules are `< 770` lines with zero external crate dependencies in `Cargo.toml`.
- `extension/manifest.json` and `Makefile` `EXT_FILES` are strictly in sync (7 files).
