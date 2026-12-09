# HANDOFF — GeminiLite

## Done
- Cleaned narrow/mobile viewport UI in `extension/clean.css` and `extension/clean.js`:
  - Zero-FOUC + JS hiding of narrow sidebar "Télécharger l'appli" / Get App promo buttons & containers (`desktop-get-app-button`, `.mavatar-signed-in-get-app-button-container`, `.mavatar-get-app-button`, `.mavatar-get-app-icon-button`, `.mavatar-download-button`, `[data-test-id="get-app-button"]`, `[data-test-id="mobile-tool-upgrade-banner"]`), plus mobile nav labels (`À propos de Gemini`, `Abonnements`, `Télécharger l'appli`).
  - Extended `cleanSettingsMenus()` to filter mobile settings bottom sheets (`mat-bottom-sheet-container`, `.mobile-settings-and-help-menu`, `mat-list-item`) while preserving protected settings & theme options, and flattened `mat-bottom-sheet-container` shadow/border.
  - Added regression test suite in `tests/extension.test.js` (16/16 suites).
- Removed latency-hiding hacks, speculative prefetch flags, and network sandbox bypass (`ada2745`, `-316` net lines).
- Profiled launcher, Blink style recalc, and extension JS hot paths and implemented real, measured optimizations:
  - `extension/clean.css`: flattened `[data-test-id]:is(...)` and `:is(bard-sidenav, side-navigation-v2)` / `:is(a, button)` wrappers so Blink's `RuleSet` bucketing and ancestor Bloom filter (`FastRejectSelector`) reject non-matching chat elements in O(1), and removed redundant `:has(...)` rules already handled by `clean.js`.
  - `extension/perf.js`: added O(1) fast-bail in `isBlockedUrl` for non-HTTP(S) URIs (`data:`, `blob:`) and Gemini's hot streaming RPC path (`/_/BardChatUi/data/`).
- Verified Blink `RecalcStyleDuration` (3 alternating runs via `bench-run`, 4,000-node Gemini-like DOM):
  - 5× initial render: **49.9 ms → 26.0 ms (-48% / 1.92× faster)**
  - 20× full-doc recalc: **168.2 ms → 65.4 ms (-61% / 2.57× faster)**
- Measured Rust launcher (`gemini-lite --close` with KWin D-Bus): **1.17 ms** median; `clean.js` fullPass: **4.2 ms** (500 streaming mutations: **2.0 ms**).

## Current state
- `bg-build make check`: **0 clippy warnings**, JS/JSON syntax OK.
- `bg-build make test`: **28/28 Rust tests** + **16/16 extension suites** passed.
- `bg-build make e2e`: **PASSED** (0 exceptions, 0 console/DNR errors).
- `bg-build make install`: installed `~/.local/bin/gemini-lite` and synced `~/.local/share/gemini-lite/extension`.

## Next
- None.
