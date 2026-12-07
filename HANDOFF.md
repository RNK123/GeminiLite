# HANDOFF — GeminiLite

## Done
- Rewrote `src/prefs.rs` into a single-pass validating JSON scanner + single-allocation byte-range splicer (**5.35x** faster clean check: 157.8 µs → 29.5 µs; **13.5x** faster dirty patch: 744.4 µs → 55.0 µs).
- Optimized `src/dbus.rs` & `src/kwin.rs`: buffered socket I/O (eliminated ~40 1-byte SASL reads), pipelined `BEGIN\r\n` + `Hello` in one `write_all` (46.9 µs → 35.1 µs), fire-and-forget `unloadScript` (`FLAG_NO_REPLY_EXPECTED`), compact KWin JS.
- Audited `src/helium.rs` against Helium 0.22.7.1 (Chromium 158): removed 7 dead switches/features, added verified `SpareRendererForSitePerProcess` (~80 MB RAM saved), `Prerender2`, `ShoppingList`, `HistoryEmbeddings`, `Compose`, `WallpaperSearch`, `--disable-component-extensions-with-background-pages`. Cleaned `src/main.rs` home fallback.
- Consolidated `extension/rules.json` from 37 → 20 DNR rules (18 full domains merged into 1 `requestDomains` rule).
- Optimized `extension/perf.js` (v3.7.0): O(1) allow fast-paths on primary Gemini/gstatic/fonts/avatar origins, `matchMedia` (**4.9x** faster), `primes-tracing` getter (**18.6x** faster), cached `TextEncoder`.
- Optimized & cleaned `extension/clean.css` (CSS Nesting for settings dividers, deduplicated `.glass-menu` opaque tokens, 0 `universal_rules_`) and `extension/clean.js` (per-batch ancestor zone memoization, chat scroller/turn skip, overlay tooltip filter, `WeakSet` hidden tracking, O(N) `topLevelNodes`: **6.6x** faster streaming, **746x** faster turn mount, **3.5x** faster tooltip hover, **7.4x** faster content pointerdown).
- Added zero-dep extension test suite `tests/extension.test.js` (7 suites) wired into `Makefile`, fixed multi-extension `--load-extension` detection in `Makefile`, rebuilt & installed.

## Current state
- `bg-build cargo test`: 19/19 passed; `node tests/extension.test.js`: 7/7 passed.
- `bg-build cargo clippy --all-targets -- -D warnings`: 0 warnings.
- Release binary & extension v3.7.0 built and installed to `~/.local/bin/gemini-lite` and `~/.local/share/gemini-lite/extension`.

## Next
- Restart the running GeminiLite Helium window when convenient so the new v3.7.0 extension and `SpareRendererForSitePerProcess` flag take effect.
