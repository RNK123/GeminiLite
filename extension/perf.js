(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  // Keep MAIN-world browser built-ins (fetch, XHR, sendBeacon, PerformanceObserver,
  // performance timings, Image.src, matchMedia, window.open) 100% native so Google's
  // WAA/BotGuard client integrity attestation never fails with Gemini error (1211).
  // Telemetry blocking is handled cleanly at the network layer by DNR (rules.json),
  // and external link/popup routing is handled by links.js + background.js.
  try {
    if (
      typeof localStorage === "object" &&
      localStorage !== null &&
      localStorage.getItem("gl_raw_ui") === "1"
    ) {
      const de = typeof document === "object" && document ? document.documentElement : null;
      if (de && de.classList && typeof de.classList.add === "function") {
        de.classList.add("gl-raw-ui");
      }
    }
  } catch (_) {}
})();
