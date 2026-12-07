# GeminiLite — Project Guide

Lightweight zero-dependency Rust launcher (`gemini-lite`) + Helium browser Clean UI & performance extension.

## Commands (wrap heavy runs with `bg-build`)
- Release build: `bg-build cargo build --release` (or `bg-build make`)
- Tests: `bg-build cargo test`
- Lint: `bg-build cargo clippy --all-targets -- -D warnings`
- Install locally: `bg-build make install`

## Architecture
- `src/` (Rust 2024, `opt-level = "z"`, LTO, zero crate deps): `main.rs`, `helium.rs`, `prefs.rs`, `dbus.rs`, `kwin.rs`.
- `extension/`: `manifest.json`, `rules.json`, `perf.js`, `clean.css`, `clean.js`.
- `assets/`: `gemini-lite.desktop`, `gemini-lite.svg`.
- `target/`: Cargo build output — never scan or edit.

## Invariants
- Keep `Cargo.toml` dependency-free unless explicitly approved.
- Verify `cargo test` and `cargo clippy --all-targets -- -D warnings` after Rust changes.
