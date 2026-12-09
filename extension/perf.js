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

  if (!rawUiAtBoot) {
    const EMPTY_ENTRY_TYPES = Object.freeze([]);
    class NoopObserver {
      static get supportedEntryTypes() { return EMPTY_ENTRY_TYPES; }
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    }
    for (const name of ["PerformanceObserver", "ReportingObserver"]) {
      if (typeof window[name] !== "function") continue;
      try {
        Object.defineProperty(window, name, { value: NoopObserver, writable: true, configurable: true });
      } catch (_) {
        window[name] = NoopObserver;
      }
    }
  }

  if (typeof Symbol === "function" && typeof Symbol.for === "function") {
    const PRIMES_SYM = Symbol.for("primes-tracing");
    let realPrimesBridge = globalThis[PRIMES_SYM];
    try {
      Object.defineProperty(globalThis, PRIMES_SYM, {
        configurable: true,
        enumerable: false,
        get: () => (isRawUiLive() ? realPrimesBridge : undefined),
        set: (val) => { realPrimesBridge = val; }
      });
    } catch (_) {}
  }

  if (typeof window.matchMedia === "function") {
    const REDUCED_MOTION_RE = /^\s*\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)\s*$/i;
    const origMatchMedia = window.matchMedia.bind(window);
    const noop = () => {};
    const returnFalse = () => false;
    window.matchMedia = function (query) {
      if (typeof query === "string" && query.length >= 24) {
        const m = REDUCED_MOTION_RE.exec(query);
        if (m && !isRawUiLive()) {
          return {
            matches: m[1].toLowerCase() === "reduce",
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

  const origSetTimeout = typeof window.setTimeout === "function" ? window.setTimeout.bind(window) : null;
  const origClearTimeout = typeof window.clearTimeout === "function" ? window.clearTimeout.bind(window) : null;

  if (typeof window.addEventListener === "function") {
    const TOGGLE_HOST_TAGS = new Set(["SIDE-NAV-TOGGLE-BUTTON", "SIDE-NAV-MENU-BUTTON"]);
    const EARLY_BAIL_TAGS = new Set([
      "MAIN", "MODEL-RESPONSE", "USER-QUERY", "RICH-TEXTAREA",
      "INPUT-AREA-V2", "INFINITE-SCROLLER", "CONVERSATIONS-LIST", "CODE-BLOCK", "MARKDOWN"
    ]);
    const TOGGLE_ARIA_RE = /menu principal|main menu|barre latérale|sidebar|développer|réduire|collapse|expand/i;
    const isEnabledButton = (el) =>
      !!(el && !el.disabled && (!el.getAttribute || el.getAttribute("aria-disabled") !== "true") && typeof el.click === "function");

    const findInstantToggleButton = (target) => {
      let innerBtn = null;
      for (let cur = target, d = 0; cur && cur.nodeType === 1 && d < 8; cur = cur.parentElement, d++) {
        const tag = cur.tagName;
        if (tag === "A" || EARLY_BAIL_TAGS.has(tag)) return null;
        if (!innerBtn && (tag === "BUTTON" || (cur.getAttribute && cur.getAttribute("role") === "button"))) {
          innerBtn = cur;
          const aria = cur.getAttribute("aria-label");
          if (aria && TOGGLE_ARIA_RE.test(aria)) return isEnabledButton(cur) ? cur : null;
          const tid = (cur.getAttribute("data-test-id") || "").toLowerCase();
          if (tid.indexOf("side-nav-menu") !== -1 || tid.indexOf("sidenav-menu") !== -1 || tid === "main-menu-button") {
            return isEnabledButton(cur) ? cur : null;
          }
        }
        if (tag === "SIDE-NAV-SPARKLE-BUTTON") return innerBtn && isEnabledButton(innerBtn) ? innerBtn : null;
        const cl = cur.classList;
        const isToggleHost =
          TOGGLE_HOST_TAGS.has(tag) ||
          !!(cl && cl.length > 0 && (
            cl.contains("close-sidenav-button") || cl.contains("close-sidenav-button-desktop") ||
            cl.contains("close-sidenav-button-mobile") || cl.contains("toggle-icon-button")
          ));
        if (isToggleHost) {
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

    window.addEventListener("pointerdown", (e) => {
      if (!e.isTrusted || e.button !== 0 || e.pointerType === "touch" || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || isRawUiLive()) return;
      const btn = findInstantToggleButton(e.target);
      if (!btn) return;
      clearSuppress();
      suppressNextTrustedClick = true;
      try { btn.click(); } catch (_) { clearSuppress(); }
    }, { capture: true, passive: true });

    window.addEventListener("pointerup", () => {
      if (!suppressNextTrustedClick) return;
      if (suppressResetTimer && origClearTimeout) origClearTimeout(suppressResetTimer);
      if (origSetTimeout) {
        suppressResetTimer = origSetTimeout(() => { suppressNextTrustedClick = false; suppressResetTimer = 0; }, 40);
      } else {
        suppressNextTrustedClick = false;
      }
    }, { capture: true, passive: true });

    window.addEventListener("pointercancel", clearSuppress, { capture: true, passive: true });
    window.addEventListener("blur", clearSuppress, { passive: true });
    window.addEventListener("click", (e) => {
      if (suppressNextTrustedClick && e.isTrusted && e.detail !== 0) {
        clearSuppress();
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
  }

  if (typeof document === "object" && document && typeof document.createElement === "function") {
    const PRECONNECT_TARGETS = [
      ["https://gemini.gstatic.com", false],
      ["https://www.gstatic.com", true],
      ["https://fonts.gstatic.com", true]
    ];
    const injectPreconnect = () => {
      const head = document.head;
      if (!head) return false;
      for (const [href, cors] of PRECONNECT_TARGETS) {
        if (head.querySelector && head.querySelector('link[rel="preconnect"][href="' + href + '"]')) continue;
        const link = document.createElement("link");
        link.rel = "preconnect";
        link.href = href;
        if (cors) link.crossOrigin = "anonymous";
        head.appendChild(link);
      }
      return true;
    };
    if (!injectPreconnect() && typeof MutationObserver === "function" && document.documentElement) {
      const headObs = new MutationObserver(() => { if (injectPreconnect()) headObs.disconnect(); });
      headObs.observe(document.documentElement, { childList: true });
    }
  }

  const CLEARCUT_SLEEP_BODY = ")]}'\n[\"86400000\"]";
  let clearcutSleepBytes = null;
  const getClearcutArrayBuffer = () => {
    if (!clearcutSleepBytes && typeof TextEncoder === "function") {
      clearcutSleepBytes = new TextEncoder().encode(CLEARCUT_SLEEP_BODY);
    }
    return clearcutSleepBytes ? clearcutSleepBytes.slice().buffer : new ArrayBuffer(0);
  };

  const ABS_BLOCK_RE =
    /^(?:https?:)?\/\/(?:play\.google(?:apis)?\.com\/log(?:[/?#]|$)|firebaselogging(?:-pa)?\.googleapis\.com(?:[/?#]|$)|clientmetrics-pa\.googleapis\.com(?:[/?#]|$)|clienttracing-pa\.(?:clients6\.google|googleapis)\.com(?:[/?#]|$)|scone-pa\.clients6\.google\.com(?:[/?#]|$)|feedback-pa\.clients6\.google\.com(?:[/?#]|$)|feedback\.googleusercontent\.com(?:[/?#]|$)|csp\.withgoogle\.com(?:[/?#]|$)|(?:www\.)?google\.com\/(?:log(?:[/?#]|$)|gen_204(?:[/?#]|$)|generate_204(?:[/?#]|$)|pagead\/|ccm\/collect|tools\/feedback\/)|(?:www\.)?google\.fr\/pagead\/|(?:[a-z0-9-]+\.)*(?:(?:google-analytics|googletagmanager|googletagservices|googlesyndication|googleadservices)\.com|doubleclick\.net)(?:[/?#]|$)|analytics\.google\.com(?:[/?#]|$)|adservice\.google\.com(?:[/?#]|$)|clients1\.google\.com\/generate_204(?:[/?#]|$)|gemini\.google\.com\/(?:gen_204|generate_204|(?:u\/\d+\/)?_\/BardChatUi\/(?:cspreport|jserror))(?:[/?#]|$)|ogads-pa\.clients6\.google\.com(?:[/?#]|$)|www\.gstatic\.com\/feedback\/|(?:[a-z0-9-]+\.)*gstatic\.com\/uservoice\/|support\.google\.com\/(?:inproduct_help|inapp)\/|ogs\.google\.com\/(?:u\/\d+\/)?widget\/app(?:[/?#]|$))/i;
  const REL_BLOCK_RE = /^\/(?:gen_204|generate_204|(?:u\/\d+\/)?_\/BardChatUi\/(?:cspreport|jserror))(?:[/?#]|$)/i;
  const CLEARCUT_LOG_RE = /^(?:https?:)?\/\/(?:play\.google(?:apis)?|(?:www\.)?google)\.com\/log(?:[/?#]|$)/i;

  const toUrlString = (v) => (typeof v === "string" ? v : v ? String(v) : "");
  const isBlockedUrl = (url) => {
    if (typeof url !== "string" || url.length === 0) return false;
    if (url.charCodeAt(0) === 47 && url.charCodeAt(1) !== 47) return REL_BLOCK_RE.test(url);
    return ABS_BLOCK_RE.test(url);
  };
  const isClearcutLogUrl = (url) => CLEARCUT_LOG_RE.test(url);

  if (typeof navigator.sendBeacon === "function") {
    const origBeacon = navigator.sendBeacon;
    navigator.sendBeacon = function (url, data) {
      if (isBlockedUrl(toUrlString(url))) return true;
      return data === undefined ? origBeacon.call(this, url) : origBeacon.call(this, url, data);
    };
  }

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === "string" ? input : !input ? "" : typeof input.url === "string" ? input.url : typeof input.href === "string" ? input.href : toUrlString(input);
      if (isBlockedUrl(url)) {
        return Promise.resolve(
          isClearcutLogUrl(url)
            ? new Response(CLEARCUT_SLEEP_BODY, { status: 200, statusText: "OK", headers: { "Content-Type": "application/json; charset=utf-8" } })
            : new Response(null, { status: 204, statusText: "No Content" })
        );
      }
      return init === undefined ? origFetch.call(this, input) : origFetch.call(this, input, init);
    };
  }

  if (typeof XMLHttpRequest === "function") {
    const blockedXhrs = new WeakMap();
    const proto = XMLHttpRequest.prototype;
    const origOpen = proto.open, origSend = proto.send, origSetHeader = proto.setRequestHeader;
    const origGetHeader = proto.getResponseHeader, origGetAllHeaders = proto.getAllResponseHeaders, origAbort = proto.abort;
    const valProp = (value) => ({ value, configurable: true });
    const XHR_OPEN_PROP = valProp(1);
    const XHR_SHADOW_KEYS = ["readyState", "status", "statusText", "responseText", "response", "responseURL"];
    const clearShadowedXhr = (xhr) => {
      try { for (const k of XHR_SHADOW_KEYS) delete xhr[k]; } catch (_) {}
    };
    const resolveXhrUrl = (u) => {
      try {
        if (typeof URL === "function" && typeof location === "object" && location && location.href) return new URL(u, location.href).href;
      } catch (_) {}
      return u;
    };

    proto.open = function (method, url, async) {
      const prev = blockedXhrs.get(this);
      if (prev) prev.aborted = true;
      const u = toUrlString(url);
      if (isBlockedUrl(u)) {
        if (prev) clearShadowedXhr(this);
        else if (typeof origAbort === "function" && this.readyState !== 0 && this.readyState !== 4) {
          try { origAbort.call(this); } catch (_) {}
        }
        blockedXhrs.set(this, {
          aborted: false,
          done: false,
          sync: arguments.length >= 3 && async === false,
          clearcut: isClearcutLogUrl(u),
          url: resolveXhrUrl(u)
        });
        try { Object.defineProperty(this, "readyState", XHR_OPEN_PROP); } catch (_) {}
        return;
      }
      if (prev) { blockedXhrs.delete(this); clearShadowedXhr(this); }
      return origOpen.apply(this, arguments);
    };

    if (typeof origSetHeader === "function") {
      proto.setRequestHeader = function () {
        return blockedXhrs.has(this) ? undefined : origSetHeader.apply(this, arguments);
      };
    }
    if (typeof origGetHeader === "function") {
      proto.getResponseHeader = function (name) {
        const s = blockedXhrs.get(this);
        if (s) return s.clearcut && s.done && typeof name === "string" && name.toLowerCase() === "content-type" ? "application/json; charset=utf-8" : null;
        return origGetHeader.apply(this, arguments);
      };
    }
    if (typeof origGetAllHeaders === "function") {
      proto.getAllResponseHeaders = function () {
        const s = blockedXhrs.get(this);
        if (s) return s.clearcut && s.done ? "content-type: application/json; charset=utf-8\r\n" : "";
        return origGetAllHeaders.apply(this, arguments);
      };
    }
    if (typeof origAbort === "function") {
      proto.abort = function () {
        const s = blockedXhrs.get(this);
        if (s) { s.aborted = true; s.done = false; return; }
        return origAbort.apply(this, arguments);
      };
    }

    proto.send = function () {
      const s = blockedXhrs.get(this);
      if (!s) return origSend.apply(this, arguments);
      const xhr = this;
      const finish = () => {
        if (s.aborted) return;
        s.done = true;
        try {
          const rt = xhr.responseType;
          const props = {
            readyState: valProp(4),
            status: valProp(s.clearcut ? 200 : 204),
            statusText: valProp(s.clearcut ? "OK" : "No Content"),
            responseURL: valProp(s.url)
          };
          if (!rt || rt === "text") {
            const body = s.clearcut ? CLEARCUT_SLEEP_BODY : "";
            props.responseText = valProp(body);
            props.response = valProp(body);
          } else {
            let typedResp = null;
            if (rt === "arraybuffer") typedResp = s.clearcut ? getClearcutArrayBuffer() : new ArrayBuffer(0);
            else if (rt === "blob" && typeof Blob === "function") {
              typedResp = s.clearcut ? new Blob([CLEARCUT_SLEEP_BODY], { type: "application/json; charset=utf-8" }) : new Blob([]);
            }
            props.response = valProp(typedResp);
          }
          Object.defineProperties(xhr, props);
        } catch (_) {}
        try {
          if (typeof xhr.dispatchEvent === "function" && typeof Event === "function") {
            for (const ev of ["readystatechange", "load", "loadend"]) xhr.dispatchEvent(new Event(ev));
          } else {
            if (typeof xhr.onreadystatechange === "function") xhr.onreadystatechange();
            if (typeof xhr.onload === "function") xhr.onload();
            if (typeof xhr.onloadend === "function") xhr.onloadend();
          }
        } catch (_) {}
      };
      if (s.sync) finish();
      else queueMicrotask(finish);
    };
  }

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
                if (typeof img.dispatchEvent === "function" && typeof Event === "function") img.dispatchEvent(new Event("load"));
                else if (typeof img.onload === "function") img.onload();
              } catch (_) {}
            });
            return;
          }
          origSet.call(this, val);
        }
      });
    }
  }

  if (typeof window.open === "function") {
    const AUTH_HOSTS = new Set(["accounts.google.com", "accounts.youtube.com", "consent.google.com", "ogs.google.com", "gds.google.com"]);
    const origWindowOpen = window.open;
    window.open = function (url) {
      const raw = typeof url === "string" ? url.trim() : url && typeof url === "object" && typeof url.href === "string" ? url.href : "";
      if (raw) {
        try {
          const u = new URL(raw, location.href);
          const h = u.hostname.toLowerCase();
          const active = !navigator || !navigator.userActivation || navigator.userActivation.isActive;
          if (
            active &&
            (u.protocol === "http:" || u.protocol === "https:") &&
            h !== "gemini.google.com" &&
            !h.endsWith(".gemini.google.com") &&
            !AUTH_HOSTS.has(h)
          ) {
            window.postMessage({ __glOpenExternal: 1, url: u.href }, location.origin);
            return null;
          }
        } catch (_) {}
      }
      return origWindowOpen.apply(this, arguments);
    };
  }
})();
