(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  let rawUiAtBoot = false;
  let cachedDocEl = null;
  let rawUiSynced = false;
  try {
    rawUiAtBoot =
      typeof localStorage === "object" && localStorage !== null && localStorage.getItem("gl_raw_ui") === "1";
  } catch (_) {}

  const syncDocEl = () => {
    const de = typeof document === "object" && document ? document.documentElement : null;
    if (!de || !de.classList) return null;
    cachedDocEl = de;
    if (!rawUiSynced) {
      if (rawUiAtBoot && typeof de.classList.add === "function") de.classList.add("gl-raw-ui");
      rawUiSynced = true;
    }
    return de;
  };
  syncDocEl();

  const isRawUiLive = () => {
    const de = cachedDocEl || syncDocEl();
    return de ? de.classList.contains("gl-raw-ui") : rawUiAtBoot;
  };

  // Neutralize Gemini's RUM/CSI PerformanceObservers (+ ReportingObserver); keeps performance.now/mark/measure intact.
  if (!rawUiAtBoot) {
    const EMPTY_ENTRY_TYPES = Object.freeze([]);
    const replaceGlobal = (name, value) => {
      try {
        Object.defineProperty(window, name, { value, writable: true, configurable: true });
      } catch (_) {
        window[name] = value;
      }
    };
    if (typeof window.PerformanceObserver === "function") {
      class NoopPerformanceObserver {
        static get supportedEntryTypes() {
          return EMPTY_ENTRY_TYPES;
        }
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      replaceGlobal("PerformanceObserver", NoopPerformanceObserver);
    }
    if (typeof window.ReportingObserver === "function") {
      class NoopReportingObserver {
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      replaceGlobal("ReportingObserver", NoopReportingObserver);
    }
  }

  // Short-circuit Gemini islands' Primes tracing bridge (Symbol.for("primes-tracing")):
  // skips span/closure wrapping, IndexedDB header lookups & 500ms tracing timeouts while preserving live Ctrl+Shift+U restore.
  if (typeof Symbol === "function" && typeof Symbol.for === "function") {
    const PRIMES_SYM = Symbol.for("primes-tracing");
    let realPrimesBridge = globalThis[PRIMES_SYM];
    try {
      Object.defineProperty(globalThis, PRIMES_SYM, {
        configurable: true,
        enumerable: false,
        get() {
          return isRawUiLive() ? realPrimesBridge : undefined;
        },
        set(val) {
          realPrimesBridge = val;
        }
      });
    } catch (_) {}
  }

  // Activate Gemini's native JS reduced-motion fast-paths (skips WAAPI layout animations & Lottie/sparkle)
  // while letting bare "(prefers-reduced-motion)" pass through so Angular Material keeps .mat-drawer-transition intact.
  if (typeof window.matchMedia === "function") {
    const REDUCED_MOTION_RE = /^\s*\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)\s*$/i;
    const origMatchMedia = window.matchMedia.bind(window);
    const noop = () => {};
    const returnFalse = () => false;
    window.matchMedia = function (query) {
      if (
        typeof query === "string" &&
        query.length >= 24 &&
        (query.indexOf("reduced-motion") !== -1 ||
          query.indexOf("otion") !== -1 ||
          query.indexOf("OTION") !== -1)
      ) {
        const m = REDUCED_MOTION_RE.exec(query);
        if (m && !isRawUiLive()) {
          return {
            matches: m[1].charCodeAt(0) !== 110 && m[1].charCodeAt(0) !== 78,
            media: query,
            onchange: null,
            addEventListener: noop,
            removeEventListener: noop,
            addListener: noop,
            removeListener: noop,
            dispatchEvent: returnFalse
          };
        }
      }
      return origMatchMedia(query);
    };
  }

  // Zero-latency sidebar button trigger (preserves Gemini's native 300ms choreographed animation):
  // Fires the toggle <button> immediately on primary mouse `pointerdown` and swallows the single trailing trusted `click`.
  const origSetTimeout = typeof window.setTimeout === "function" ? window.setTimeout.bind(window) : null;
  const origClearTimeout = typeof window.clearTimeout === "function" ? window.clearTimeout.bind(window) : null;

  if (typeof window.addEventListener === "function") {
    const TOGGLE_HOST_TAGS = new Set(["SIDE-NAV-TOGGLE-BUTTON", "SIDE-NAV-MENU-BUTTON"]);
    const EARLY_BAIL_TAGS = new Set([
      "MAIN",
      "MODEL-RESPONSE",
      "USER-QUERY",
      "RICH-TEXTAREA",
      "INPUT-AREA-V2",
      "INFINITE-SCROLLER",
      "CONVERSATIONS-LIST",
      "CODE-BLOCK",
      "MARKDOWN"
    ]);
    const TOGGLE_ARIA_RE = /menu principal|main menu|barre latérale|sidebar|développer|réduire|collapse|expand/i;
    const isEnabledButton = (el) =>
      !!(
        el &&
        !el.disabled &&
        (!el.getAttribute || el.getAttribute("aria-disabled") !== "true") &&
        typeof el.click === "function"
      );

    // Strictly resolves an actual sidebar open/close <button> (never the expanded <a href="/"> Gemini logo link).
    const findInstantToggleButton = (target) => {
      let cur = target;
      let innerBtn = null;
      for (let d = 0; cur && cur.nodeType === 1 && d < 8; cur = cur.parentElement, d++) {
        const tag = cur.tagName;
        if (tag === "A" || EARLY_BAIL_TAGS.has(tag)) return null;
        if (!innerBtn && (tag === "BUTTON" || (cur.getAttribute && cur.getAttribute("role") === "button"))) {
          innerBtn = cur;
          const aria = cur.getAttribute("aria-label");
          if (aria && TOGGLE_ARIA_RE.test(aria)) return isEnabledButton(cur) ? cur : null;
          const tid = cur.getAttribute("data-test-id");
          if (tid) {
            const ltid = tid.toLowerCase();
            if (ltid.indexOf("side-nav-menu") !== -1 || ltid.indexOf("sidenav-menu") !== -1 || ltid === "main-menu-button") {
              return isEnabledButton(cur) ? cur : null;
            }
          }
        }
        if (tag === "SIDE-NAV-SPARKLE-BUTTON") {
          return innerBtn && isEnabledButton(innerBtn) ? innerBtn : null;
        }
        if (TOGGLE_HOST_TAGS.has(tag)) {
          const btn = innerBtn || (cur.querySelector && cur.querySelector('button, [role="button"]'));
          return isEnabledButton(btn) ? btn : isEnabledButton(cur) ? cur : null;
        }
        const cl = cur.classList;
        if (
          cl &&
          cl.length > 0 &&
          (cl.contains("close-sidenav-button") ||
            cl.contains("close-sidenav-button-desktop") ||
            cl.contains("close-sidenav-button-mobile") ||
            cl.contains("toggle-icon-button"))
        ) {
          const btn = innerBtn || (cur.querySelector && cur.querySelector('button, [role="button"]'));
          return isEnabledButton(btn) ? btn : isEnabledButton(cur) ? cur : null;
        }
      }
      return null;
    };

    let suppressNextTrustedClick = false;
    let suppressResetTimer = 0;
    const clearSuppress = () => {
      suppressNextTrustedClick = false;
      if (suppressResetTimer && origClearTimeout) {
        origClearTimeout(suppressResetTimer);
        suppressResetTimer = 0;
      }
    };

    window.addEventListener(
      "pointerdown",
      (e) => {
        if (
          !e.isTrusted ||
          e.button !== 0 ||
          e.pointerType === "touch" ||
          e.ctrlKey ||
          e.shiftKey ||
          e.altKey ||
          e.metaKey ||
          isRawUiLive()
        ) {
          return;
        }
        const btn = findInstantToggleButton(e.target);
        if (!btn) return;
        clearSuppress();
        suppressNextTrustedClick = true;
        try {
          btn.click();
        } catch (_) {
          clearSuppress();
        }
      },
      { capture: true, passive: true }
    );

    window.addEventListener(
      "pointerup",
      () => {
        if (!suppressNextTrustedClick) return;
        if (suppressResetTimer && origClearTimeout) origClearTimeout(suppressResetTimer);
        if (origSetTimeout) {
          suppressResetTimer = origSetTimeout(() => {
            suppressNextTrustedClick = false;
            suppressResetTimer = 0;
          }, 40);
        } else {
          suppressNextTrustedClick = false;
        }
      },
      { capture: true, passive: true }
    );

    window.addEventListener("pointercancel", clearSuppress, { capture: true, passive: true });
    window.addEventListener("blur", clearSuppress, { passive: true });

    window.addEventListener(
      "click",
      (e) => {
        if (suppressNextTrustedClick && e.isTrusted && e.detail !== 0) {
          clearSuppress();
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      },
      true
    );
  }

  // Early TLS preconnect hints matching real credentials modes from Gemini's HTTP cache:
  // gemini.gstatic.com serves Boq JS bundles without ACAO (no-cors socket pool -> no crossOrigin);
  // www.gstatic.com (ES module islands) and fonts.gstatic.com (fonts) use anonymous CORS.
  if (typeof document === "object" && document && typeof document.createElement === "function") {
    const PRECONNECT_TARGETS = [
      { href: "https://gemini.gstatic.com", cors: false },
      { href: "https://www.gstatic.com", cors: true },
      { href: "https://fonts.gstatic.com", cors: true }
    ];
    const injectPreconnect = () => {
      const head = document.head;
      if (!head) return false;
      for (let i = 0; i < PRECONNECT_TARGETS.length; i++) {
        const target = PRECONNECT_TARGETS[i];
        if (head.querySelector && head.querySelector('link[rel="preconnect"][href="' + target.href + '"]')) continue;
        const link = document.createElement("link");
        link.rel = "preconnect";
        link.href = target.href;
        if (target.cors) link.crossOrigin = "anonymous";
        head.appendChild(link);
      }
      return true;
    };
    if (!injectPreconnect() && typeof MutationObserver === "function" && document.documentElement) {
      const headObs = new MutationObserver(() => {
        if (injectPreconnect()) headObs.disconnect();
      });
      headObs.observe(document.documentElement, { childList: true });
    }
  }

  // Fast URL classifier (O(1) char-dispatch allow fast-paths + non-capturing V8 Irregexp).
  // Note: www.gstatic.com/generate_204 is strictly ALLOWED (Gemini's online/offline connectivity probe).
  const CLEARCUT_SLEEP_BODY = ")]}'\n[\"86400000\"]";
  let clearcutSleepBytes = null;
  const getClearcutArrayBuffer = () => {
    if (!clearcutSleepBytes && typeof TextEncoder === "function") {
      clearcutSleepBytes = new TextEncoder().encode(CLEARCUT_SLEEP_BODY);
    }
    return clearcutSleepBytes ? clearcutSleepBytes.slice().buffer : new ArrayBuffer(0);
  };

  // Non-capturing Irregexp anchored at scheme/origin (V8 compiles to native machine code).
  const ABS_BLOCK_RE =
    /^(?:https?:)?\/\/(?:play\.google(?:apis)?\.com\/log(?:[/?#]|$)|firebaselogging(?:-pa)?\.googleapis\.com(?:[/?#]|$)|clientmetrics-pa\.googleapis\.com(?:[/?#]|$)|clienttracing-pa\.(?:clients6\.google|googleapis)\.com(?:[/?#]|$)|scone-pa\.clients6\.google\.com(?:[/?#]|$)|feedback-pa\.clients6\.google\.com(?:[/?#]|$)|feedback\.googleusercontent\.com(?:[/?#]|$)|csp\.withgoogle\.com(?:[/?#]|$)|(?:www\.)?google\.com\/(?:log(?:[/?#]|$)|gen_204(?:[/?#]|$)|generate_204(?:[/?#]|$)|pagead\/|ccm\/collect|tools\/feedback\/)|(?:www\.)?google\.fr\/pagead\/|(?:[a-z0-9-]+\.)*(?:(?:google-analytics|googletagmanager|googletagservices|googlesyndication|googleadservices)\.com|doubleclick\.net)(?:[/?#]|$)|analytics\.google\.com(?:[/?#]|$)|adservice\.google\.com(?:[/?#]|$)|clients1\.google\.com\/generate_204(?:[/?#]|$)|gemini\.google\.com\/(?:gen_204|generate_204|(?:u\/\d+\/)?_\/BardChatUi\/(?:cspreport|jserror))(?:[/?#]|$)|ogads-pa\.clients6\.google\.com(?:[/?#]|$)|www\.gstatic\.com\/feedback\/|(?:[a-z0-9-]+\.)*gstatic\.com\/uservoice\/|support\.google\.com\/(?:inproduct_help|inapp)\/|ogs\.google\.com\/(?:u\/\d+\/)?widget\/app(?:[/?#]|$))/i;

  const REL_BLOCK_RE = /^\/(?:gen_204|generate_204|(?:u\/\d+\/)?_\/BardChatUi\/(?:cspreport|jserror))(?:[/?#]|$)/i;
  const CLEARCUT_LOG_RE = /^(?:https?:)?\/\/(?:play\.google(?:apis)?|(?:www\.)?google)\.com\/log(?:[/?#]|$)/i;

  const toUrlString = (v) => (typeof v === "string" ? v : v ? String(v) : "");

  function isMultiAccountDataPath(url, start) {
    const c = url.charCodeAt(start);
    if ((c !== 117 && c !== 85) || url.charCodeAt(start + 1) !== 47) return false;
    let i = start + 2;
    const d0 = i;
    while (i < url.length) {
      const d = url.charCodeAt(i);
      if (d >= 48 && d <= 57) i++;
      else break;
    }
    return i > d0 && url.startsWith("/_/BardChatUi/data/", i);
  }

  function isBlockedUrl(url) {
    if (typeof url !== "string" || url.length === 0) return false;
    const c0 = url.charCodeAt(0);

    // Relative or protocol-relative URL ('/')
    if (c0 === 47) {
      const c1 = url.charCodeAt(1);
      if (c1 !== 47) {
        if (c1 === 95) return url.charCodeAt(14) === 100 ? false : REL_BLOCK_RE.test(url);
        if (c1 === 117 || c1 === 85) {
          if (url.charCodeAt(2) !== 47) return false;
          return isMultiAccountDataPath(url, 1) ? false : REL_BLOCK_RE.test(url);
        }
        if (c1 === 103 || c1 === 71) return REL_BLOCK_RE.test(url);
        return false;
      }
      return ABS_BLOCK_RE.test(url);
    }

    // Fast reject data:, blob:, chrome-extension:, etc.
    if (c0 !== 104 && c0 !== 72) return false;

    // O(1) allow fast-paths for the highest-frequency Gemini HTTPS origins (zero regex execution)
    if (c0 === 104 && url.charCodeAt(4) === 115 && url.charCodeAt(7) === 47) {
      const h0 = url.charCodeAt(8);
      if (h0 === 103) {
        const h1 = url.charCodeAt(15);
        if (h1 === 115 && url.startsWith("gemini.gstatic.com/", 8)) {
          const p0 = url.charCodeAt(27);
          if (p0 !== 117 && p0 !== 85) return false;
        } else if (
          h1 === 103 &&
          url.startsWith("gemini.google.com/", 8) &&
          ((url.charCodeAt(26) === 95 && url.charCodeAt(40) === 100 && url.startsWith("_/BardChatUi/data/", 26)) ||
            isMultiAccountDataPath(url, 26))
        ) {
          return false;
        }
      } else if (h0 === 119) {
        if (url.charCodeAt(13) === 115 && url.startsWith("www.gstatic.com/", 8)) {
          const p0 = url.charCodeAt(24);
          if (p0 !== 102 && p0 !== 70 && p0 !== 117 && p0 !== 85) return false;
        }
      } else if (h0 === 102) {
        if (url.startsWith("fonts.googleapis.com/", 8)) return false;
        if (url.startsWith("fonts.gstatic.com/", 8)) {
          const p0 = url.charCodeAt(26);
          if (p0 !== 117 && p0 !== 85) return false;
        }
      } else if (h0 === 108) {
        if (url.startsWith("lh3.googleusercontent.com/", 8)) return false;
      } else if (h0 === 97) {
        if (url.charCodeAt(9) === 99 && url.startsWith("accounts.google.com/", 8)) return false;
      }
    }

    return ABS_BLOCK_RE.test(url);
  }

  const isClearcutLogUrl = (url) => {
    const c0 = url.charCodeAt(0);
    if (c0 === 47 && url.charCodeAt(1) !== 47) return false;
    return CLEARCUT_LOG_RE.test(url);
  };

  if (typeof navigator.sendBeacon === "function") {
    const origBeacon = navigator.sendBeacon;
    navigator.sendBeacon = function (url, data) {
      if (isBlockedUrl(toUrlString(url))) return true;
      return data === undefined ? origBeacon.call(this, url) : origBeacon.call(this, url, data);
    };
  }

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    const extractFetchUrl = (input) => {
      if (typeof input === "string") return input;
      if (!input) return "";
      if (typeof input.url === "string") return input.url;
      if (typeof input.href === "string") return input.href;
      return toUrlString(input);
    };
    window.fetch = function (input, init) {
      const url = extractFetchUrl(input);
      if (isBlockedUrl(url)) {
        if (isClearcutLogUrl(url)) {
          return Promise.resolve(
            new Response(CLEARCUT_SLEEP_BODY, {
              status: 200,
              statusText: "OK",
              headers: { "Content-Type": "application/json; charset=utf-8" }
            })
          );
        }
        return Promise.resolve(new Response(null, { status: 204, statusText: "No Content" }));
      }
      return init === undefined ? origFetch.call(this, input) : origFetch.call(this, input, init);
    };
  }

  if (typeof XMLHttpRequest === "function") {
    const blockedXhrs = new WeakMap();
    const proto = XMLHttpRequest.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;
    const origSetHeader = proto.setRequestHeader;
    const origGetHeader = proto.getResponseHeader;
    const origGetAllHeaders = proto.getAllResponseHeaders;
    const origAbort = proto.abort;
    const XHR_OPEN_PROP = { value: 1, configurable: true };
    const XHR_DONE_PROPS = {
      readyState: { value: 4, configurable: true },
      status: { value: 204, configurable: true },
      statusText: { value: "No Content", configurable: true },
      responseText: { value: "", configurable: true },
      response: { value: "", configurable: true }
    };
    const XHR_CLEARCUT_PROPS = {
      readyState: { value: 4, configurable: true },
      status: { value: 200, configurable: true },
      statusText: { value: "OK", configurable: true },
      responseText: { value: CLEARCUT_SLEEP_BODY, configurable: true },
      response: { value: CLEARCUT_SLEEP_BODY, configurable: true }
    };
    const XHR_SHADOW_KEYS = ["readyState", "status", "statusText", "responseText", "response", "responseURL"];
    const clearShadowedXhr = (xhr) => {
      try {
        for (let i = 0; i < XHR_SHADOW_KEYS.length; i++) delete xhr[XHR_SHADOW_KEYS[i]];
      } catch (_) {}
    };
    const resolveXhrUrl = (u) => {
      try {
        if (typeof URL === "function" && typeof location === "object" && location && location.href) {
          return new URL(u, location.href).href;
        }
      } catch (_) {}
      return u;
    };

    proto.open = function (method, url, async) {
      const prev = blockedXhrs.get(this);
      if (prev) prev.aborted = true;
      const u = toUrlString(url);
      if (isBlockedUrl(u)) {
        if (prev) {
          clearShadowedXhr(this);
        } else if (typeof origAbort === "function" && this.readyState !== 0 && this.readyState !== 4) {
          try {
            origAbort.call(this);
          } catch (_) {}
        }
        blockedXhrs.set(this, {
          aborted: false,
          done: false,
          sync: arguments.length >= 3 && async === false,
          clearcut: isClearcutLogUrl(u),
          url: resolveXhrUrl(u)
        });
        try {
          Object.defineProperty(this, "readyState", XHR_OPEN_PROP);
        } catch (_) {}
        return;
      }
      if (prev) {
        blockedXhrs.delete(this);
        clearShadowedXhr(this);
      }
      return origOpen.apply(this, arguments);
    };

    if (typeof origSetHeader === "function") {
      proto.setRequestHeader = function () {
        return blockedXhrs.has(this) ? undefined : origSetHeader.apply(this, arguments);
      };
    }

    if (typeof origGetHeader === "function") {
      proto.getResponseHeader = function (name) {
        const state = blockedXhrs.get(this);
        if (state) {
          return state.clearcut && state.done && typeof name === "string" && name.toLowerCase() === "content-type"
            ? "application/json; charset=utf-8"
            : null;
        }
        return origGetHeader.apply(this, arguments);
      };
    }

    if (typeof origGetAllHeaders === "function") {
      proto.getAllResponseHeaders = function () {
        const state = blockedXhrs.get(this);
        if (state) {
          return state.clearcut && state.done ? "content-type: application/json; charset=utf-8\r\n" : "";
        }
        return origGetAllHeaders.apply(this, arguments);
      };
    }

    if (typeof origAbort === "function") {
      proto.abort = function () {
        const state = blockedXhrs.get(this);
        if (state) {
          state.aborted = true;
          state.done = false;
          return;
        }
        return origAbort.apply(this, arguments);
      };
    }

    proto.send = function () {
      const state = blockedXhrs.get(this);
      if (!state) return origSend.apply(this, arguments);
      const xhr = this;
      const finish = () => {
        if (state.aborted) return;
        state.done = true;
        try {
          const rt = xhr.responseType;
          const baseProps = state.clearcut ? XHR_CLEARCUT_PROPS : XHR_DONE_PROPS;
          const urlProp = { value: state.url, configurable: true };
          if (!rt || rt === "text") {
            Object.defineProperties(xhr, baseProps);
            Object.defineProperty(xhr, "responseURL", urlProp);
          } else {
            let typedResp = null;
            if (rt === "arraybuffer") {
              typedResp = state.clearcut ? getClearcutArrayBuffer() : new ArrayBuffer(0);
            } else if (rt === "blob" && typeof Blob === "function") {
              typedResp = state.clearcut
                ? new Blob([CLEARCUT_SLEEP_BODY], { type: "application/json; charset=utf-8" })
                : new Blob([]);
            }
            Object.defineProperties(xhr, {
              readyState: baseProps.readyState,
              status: baseProps.status,
              statusText: baseProps.statusText,
              response: { value: typedResp, configurable: true },
              responseURL: urlProp
            });
          }
        } catch (_) {}
        try {
          if (typeof xhr.dispatchEvent === "function" && typeof Event === "function") {
            xhr.dispatchEvent(new Event("readystatechange"));
            xhr.dispatchEvent(new Event("load"));
            xhr.dispatchEvent(new Event("loadend"));
          } else {
            if (typeof xhr.onreadystatechange === "function") xhr.onreadystatechange();
            if (typeof xhr.onload === "function") xhr.onload();
            if (typeof xhr.onloadend === "function") xhr.onloadend();
          }
        } catch (_) {}
      };
      if (state.sync) finish();
      else queueMicrotask(finish);
    };
  }

  // Short-circuit JS Image telemetry pixels (e.g. new Image().src = "/gen_204?...") with O(1) pass-through on real images.
  if (typeof HTMLImageElement === "function") {
    const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
    if (desc && desc.configurable && typeof desc.set === "function") {
      const origSet = desc.set;
      Object.defineProperty(HTMLImageElement.prototype, "src", {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function (val) {
          if (isBlockedUrl(toUrlString(val))) {
            const img = this;
            queueMicrotask(() => {
              try {
                if (typeof img.dispatchEvent === "function" && typeof Event === "function") {
                  img.dispatchEvent(new Event("load"));
                } else if (typeof img.onload === "function") {
                  img.onload();
                }
              } catch (_) {}
            });
            return;
          }
          origSet.call(this, val);
        }
      });
    }
  }

  // Route external window.open() calls to the OS default browser via links.js -> background.js.
  if (typeof window.open === "function") {
    const AUTH_HOSTS = new Set([
      "accounts.google.com",
      "accounts.youtube.com",
      "consent.google.com",
      "ogs.google.com",
      "gds.google.com"
    ]);
    const isExternalParsedUrl = (u) => {
      if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return false;
      const h = u.hostname.toLowerCase();
      if (h === "gemini.google.com" || h.endsWith(".gemini.google.com")) return false;
      return !AUTH_HOSTS.has(h);
    };
    const origWindowOpen = window.open;
    window.open = function (url) {
      let raw = "";
      if (typeof url === "string") raw = url.trim();
      else if (url && typeof url === "object" && typeof url.href === "string") raw = url.href;
      if (raw) {
        try {
          const resolved = new URL(raw, location.href);
          const active = !navigator || !navigator.userActivation || navigator.userActivation.isActive;
          if (active && isExternalParsedUrl(resolved)) {
            window.postMessage({ __glOpenExternal: 1, url: resolved.href }, location.origin);
            return null;
          }
        } catch (_) {}
      }
      return origWindowOpen.apply(this, arguments);
    };
  }
})();
