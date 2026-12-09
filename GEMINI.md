# GeminiLite — Project Guide

Lightweight zero-dependency Rust launcher (`gemini-lite`) + Helium browser Clean UI & performance extension.

## Commands (wrap heavy runs with `bg-build`)
- Release build: `bg-build cargo build --release` (or `bg-build make`)
- Tests: `bg-build make test` (`cargo test` + `node tests/extension.test.js`)
- E2E browser log check: `bg-build make e2e` (`tests/e2e-chromium-logs.mjs`)
- Teamwork benchmark: `bench-run node scripts/bench-teamwork.mjs` (or `bench-run make bench`)
- Lint: `bg-build make check` (`cargo clippy --all-targets -- -D warnings` + extension JS/JSON syntax)
- Diagnostics: `gemini-lite --logs` (or `make logs` → `~/.local/share/gemini-lite/diagnostics.log`)
- Install locally: `bg-build make install`

## Architecture
- `src/` (Rust 2024, `opt-level = "z"`, LTO, zero crate deps, all < 770 lines): `main.rs`, `diag.rs`, `helium.rs`, `native_host.rs`, `prefs.rs`, `dbus.rs`, `kwin.rs`.
- `extension/`: `manifest.json`, `rules.json`, `perf.js`, `clean.css`, `clean.js`, `links.js`, `background.js` (kept synced with `Makefile` `EXT_FILES`).
- `tests/`: `extension.test.js` (zero-dep Node.js MV3/CSS/JS verification suite, 12 suites).
- `assets/`: `gemini-lite.desktop`, `gemini-lite.svg`.
- `target/`: Cargo build output — never scan or edit.

## Invariants
- Keep `Cargo.toml` dependency-free unless explicitly approved.
- Keep `extension/manifest.json` content scripts and `Makefile` `EXT_FILES` strictly in sync (verified by `tests/extension.test.js`).
- Verify `cargo test`, `node tests/extension.test.js`, and `cargo clippy --all-targets -- -D warnings` after changes.
