# HANDOFF — GeminiLite

## Done
- **Drastic RAM, CPU & GPU reduction (zero UX compromise)**:
  - `src/helium.rs`: Auto-selects ANGLE-Vulkan (`--use-gl=angle --use-angle=vulkan`) on Wayland when a hardware Vulkan ICD is present (keeping Chromium's Skia `Vulkan` feature disabled); caps GPU memory (`128 MiB`), disables MSAA raster (`0`), sets `--num-raster-threads=2`, tunes V8 (`--max-semi-space-size=2 --memory-reducer-for-small-heaps --flush-bytecode --flush-baseline-code`), and enables Chromium 158 memory/GPU/CPU reclaimers (`UseZstdForParkableStrings`, `CompressParkableStrings`, `ANGLETrimMemory`, `ReclaimPrepaintTilesWhenIdle`, `MemoryPurgeInBackground`, `MemoryPurgeOnFreeze`, `PartitionAllocMemoryReclaimer`, `V8MemoryReducer`, `AlignWakeUps`, `IntensiveWakeUpThrottling`) while disabling `BackForwardCache`, `MemoryCacheStrongReference`, `V8ScavengerHigherCapacity`, and telemetry/ad features.
  - `src/prefs.rs`: Pre-disables unused `extstore_fixups` (`jfnekidfgkhnfagaabpddmioknbjglgp`) alongside `uBlock Origin` in isolated `Default/Preferences`.
  - `extension/background.js`: Attaches `chrome.tabs.onUpdated` / `onRemoved` only while tracking `about:blank` Gemini child tabs (with TTL cleanup), allowing the 28 MiB MV3 service worker to idle-terminate.
  - `extension/clean.css`: Hides `zero-state-takeover-collage` (25 marketing images + 10 infinite `takeover-float` animations), removes permanent `will-change: opacity` on `.chat-history` and 20px blur shadows on dialogs/FAB, and adds `content-visibility: auto; contain-intrinsic-size: auto 500px` on off-screen `.conversation-container` turns (preserving `.mcp-pseudo-fullscreen-active-turn` and `:last-child`).
  - `extension/perf.js`: Disables unbounded `PerformanceResourceTiming` buffer (`setResourceTimingBufferSize(0)` + `clearResourceTimings()`).
- **Verified on real Wayland (`--ozone-platform=wayland --app=https://gemini.google.com/app`, RX 9060 XT RADV)**:
  - `PSS`: `606.5 MiB → 499.0 MiB` (`-17.7%`) | `PrivDirty`: `340.2 MiB → 227.1 MiB` (`-33.2%`)
  - `VRAM`: `177.0 MiB → 139.9 MiB` (`-21.0%`) | `GTT`: `12.0 MiB → 10.1 MiB` (`-15.8%`)
  - `Idle CPU (5s)`: `15.00% → 0.00%` | `Idle GPU GFX (5s)`: `106.3 ms → 0.0 ms` | `extSW`: `TERMINATED` at 40s
  - 60-turn chat benchmark: `TaskDuration` `-53%` (`244.1 → 114.1 ms`), `LayoutDuration` `-37%`, `Renderer PrivDirty` `-37%`.

## Current state
- `bg-build make check`: **0 clippy warnings**, JS/JSON syntax OK.
- `bg-build make test`: **29/29 Rust tests** + **16/16 extension suites** passed.
- `bg-build make e2e`: **PASSED** (0 exceptions, 0 console/DNR errors).
- `bg-build make install`: installed `~/.local/bin/gemini-lite` and synced `~/.local/share/gemini-lite/extension`.

## Next
- None.
