(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  // Keep MAIN-world browser built-ins (fetch, XHR, sendBeacon, PerformanceObserver,
  // performance timings, Image.src, window.open) 100% native so Google's
  // WAA/BotGuard client integrity attestation stays intact.
  // Telemetry blocking is handled at the network layer by DNR (rules.json),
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

  // Workaround for Gemini error (1211) in Chromium --app= / standalone PWA windows:
  // Normalize the two DOM/JS signals that distinguish TYPE_APP from a normal tab:
  // 1. display-mode media queries -> browser (never standalone / minimal-ui)
  // 2. BarProp.visible (locationbar/toolbar/menubar/personalbar/statusbar) -> true
  const DISPLAY_MODE_RE = /\bdisplay-mode\s*:\s*([a-z-]+)/gi;
  const NON_BROWSER_MODES = new Set([
    "standalone",
    "minimal-ui",
    "window-controls-overlay",
    "tabbed",
  ]);

  function rewriteDisplayModeQuery(query) {
    let touched = false;
    const rewritten = query.replace(DISPLAY_MODE_RE, (full, mode) => {
      const m = mode.toLowerCase();
      if (m === "browser") {
        touched = true;
        return "min-width: 0px";
      }
      if (NON_BROWSER_MODES.has(m)) {
        touched = true;
        return "min-width: 1000000px";
      }
      return full;
    });
    return touched ? rewritten : null;
  }

  const origMatchMedia = window.matchMedia;
  if (typeof origMatchMedia === "function") {
    window.matchMedia = function matchMedia(query) {
      const ctx = this && typeof this === "object" ? this : window;
      const mql = origMatchMedia.call(ctx, query);
      if (typeof query !== "string" || !mql) return mql;
      const rewritten = rewriteDisplayModeQuery(query);
      if (!rewritten) return mql;
      try {
        Object.defineProperty(mql, "matches", {
          configurable: true,
          enumerable: true,
          get() {
            return !!origMatchMedia.call(window, rewritten).matches;
          },
        });
      } catch (_) {}
      return mql;
    };
  }

  // Normalize BarProp.visible to true (in Chromium --app= windows, locationbar/toolbar/menubar
  // report visible === false whereas normal browser tabs report visible === true).
  const BAR_PROPS = ["locationbar", "menubar", "personalbar", "statusbar", "toolbar"];
  try {
    const bp = typeof window.BarProp === "function" ? window.BarProp.prototype : null;
    const desc = bp ? Object.getOwnPropertyDescriptor(bp, "visible") : null;
    if (bp && (!desc || desc.configurable)) {
      Object.defineProperty(bp, "visible", {
        configurable: true,
        enumerable: true,
        get() {
          return true;
        },
      });
    } else {
      for (let i = 0; i < BAR_PROPS.length; i++) {
        const bar = window[BAR_PROPS[i]];
        if (bar && typeof bar === "object" && bar.visible === false) {
          try {
            Object.defineProperty(bar, "visible", {
              configurable: true,
              enumerable: true,
              get() {
                return true;
              },
            });
          } catch (_) {}
        }
      }
    }
  } catch (_) {}
})();
