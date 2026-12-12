(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  // Anti-1211 invariant:
  // Never execute in MAIN world and never wrap or redefine any window/DOM built-in
  // (fetch, XHR, sendBeacon, matchMedia, BarProp, PerformanceObserver, window.open).
  // Google's WAA / BotGuard VM verifies Function.prototype.toString and prototype
  // descriptors before minting StreamGenerate integrity tokens; keeping all page-world
  // globals 100% native prevents Gemini generation refusals (error 1211).
  try {
    if (typeof localStorage === "object" && localStorage !== null && localStorage.getItem("gl_raw_ui") === "1") {
      const de = typeof document === "object" && document ? document.documentElement : null;
      if (de && de.classList && typeof de.classList.add === "function") {
        de.classList.add("gl-raw-ui");
      }
    }
  } catch (_) {}
})();
