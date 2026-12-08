# HANDOFF — GeminiLite

## Done
- Implemented external-browser link routing via Chromium MV3 Native Messaging (`com.geminilite.opener`):
  - `src/native_host.rs`: zero-dep safe Rust native messaging host (`--native-host`, `--install-native-host`, `chrome-extension://hgnhmoommlnhfljgoijnplbefookaepa/`), URL validation, sanitized `xdg-open` / `kde-open` / `gio open` spawning, and atomic manifest installation in `helium::launch` + `make install`.
  - `extension/manifest.json`: deterministic `"key"` (`hgnhmoommlnhfljgoijnplbefookaepa`), `"nativeMessaging"` + `"tabs"` permissions, ephemeral `"background.js"` service worker, and `"links.js"` content script.
  - `extension/links.js`, `extension/perf.js` (`window.open`), and `extension/background.js`: route external `http(s)` links & child tabs to the OS default browser while keeping `gemini.google.com` and Google auth hosts inside GeminiLite.
- Expanded `cargo test` (25 tests) and `tests/extension.test.js` (15 suites); verified `make check`, `make test`, `make e2e`, and `make install`.

## Current state
- `bg-build make check`: **0 clippy warnings**, JS/JSON syntax OK.
- `bg-build make test`: **25/25 Rust tests** + **15/15 extension suites** passed.
- `bg-build make e2e`: **PASSED** (0 exceptions, 0 console/DNR errors).
- Installed `~/.local/bin/gemini-lite`, extension files, and `~/.local/share/gemini-lite/profile/NativeMessagingHosts/com.geminilite.opener.json`.

## Next
- Restart the running GeminiLite window once so Helium reloads the updated extension.
