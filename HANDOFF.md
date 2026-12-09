# HANDOFF — GeminiLite

## Done
- Audited and removed latency-hiding hacks, speculative preloading, and silent security trade-offs (`-318` net lines):
  - `extension/perf.js`: removed `pointerdown` early-click hijacking and speculative `<link rel="preconnect">` injection; kept telemetry/Clearcut neutralization, `NoopObserver`, `primes-tracing` block, `prefers-reduced-motion`, and external link routing.
  - `extension/clean.js`: removed 340 ms `sidenavAnimatingUntil` MutationObserver freeze (eliminating artificial cleanup lag on sidebar open).
  - `src/helium.rs`: removed `NetworkServiceInProcess2` / `NetworkServiceOutOfProcess` overrides (restoring full Chromium network-process sandboxing), `SimpleCachePrefetchExperiment2`, and `--origin-to-force-quic-on=...`; kept persistent 256 MiB disk cache, direct `execve`, `--ui-toolkit=fallback` + PortalTheme, `--process-per-site`, and browser-chrome feature stripping.
  - `src/prefs.rs`: removed `"net":{"network_prediction_options":0}` patching; kept uBlock Origin disablement in isolated profile.
  - `Makefile`: stopped writing Wayland-incompatible Vulkan flags on `make install`.
- Measured Helium cold boot (5 alternating runs via `bench-run`): **75.5 ms** before vs **77.0 ms** after (+1.5 ms, confirming the removed flags/sandbox bypass had negligible real benefit).

## Current state
- `bg-build make check`: **0 clippy warnings**, JS/JSON syntax OK.
- `bg-build make test`: **28/28 Rust tests** + **15/15 extension suites** passed.
- `bg-build make e2e`: **PASSED** (0 exceptions, 0 console/DNR errors).
- `bg-build make install`: installed `~/.local/bin/gemini-lite` and synced `~/.local/share/gemini-lite/extension`.

## Next
- None.
