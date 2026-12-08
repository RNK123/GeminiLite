# HANDOFF — GeminiLite

## Done
- Maximized genuine cold-start speed (zero pre-launch daemons, zero UX/security compromises):
  - `src/dbus.rs` & `src/kwin.rs`: added `PortalTheme` (`org.freedesktop.portal.Settings.Read` `color-scheme`) reusing KWin's existing `DBusConn` on miss (with oneshot fallback in `src/helium.rs`).
  - `src/helium.rs` & `src/main.rs`:
    - Wayland + active portal: `--ui-toolkit=fallback --enable-wayland-ime` (+ `--force-dark-mode` when dark) unless overridden in `helium-browser-flags.conf`, cutting `InitializeToolkit` from ~57 ms to ~9 ms.
    - Wayland GPU: strips incompatible `Vulkan,DefaultANGLEVulkan,VulkanFromANGLE` on Wayland (eliminates `wayland_surface_factory.cc:248` error & double RADV probe) while keeping HW raster/zero-copy/EGL.
    - Process & network: `--process-per-site` (eliminates throwaway 2nd Renderer), `NetworkServiceInProcess2` + `--disable-features=...,NetworkServiceOutOfProcess,Glic,HistoryClusters,SegmentationPlatform`, `SimpleCachePrefetchExperiment2`, and `--origin-to-force-quic-on=...` for Gemini/gstatic/fonts origins.
    - `LD_LIBRARY_PATH`: only appends `/opt/helium-browser-bin/lib{,.target}` when present.
- Expanded Rust unit tests (28/28 passing) and verified 5-trial no-tracing benchmark:
  - `CDP`: 150 ms -> 103 ms | `timeOrigin`: 170 ms -> 124 ms | `reqAt`: 226 ms -> 174 ms | `FCP`: 473 ms -> 388 ms | `inputReady`: 653 ms -> 588 ms.

## Current state
- `bg-build make check`: **0 clippy warnings**, JS/JSON syntax OK.
- `bg-build make test`: **28/28 Rust tests** + **15/15 extension suites** passed.
- `bg-build make e2e`: **PASSED** (0 exceptions, 0 console/DNR errors).
- `bg-build make install`: installed `~/.local/bin/gemini-lite`.

## Next
- None.
