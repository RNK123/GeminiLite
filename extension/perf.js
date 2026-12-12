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
    if (typeof performance === "object" && performance) {
      try {
        if (typeof performance.setResourceTimingBufferSize === "function") performance.setResourceTimingBufferSize(0);
        if (typeof performance.clearResourceTimings === "function") performance.clearResourceTimings();
      } catch (_) {}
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
    class ReducedMotionMQL {
      constructor(matches, media) {
        this.matches = matches;
        this.media = media;
        this.onchange = null;
      }
      addEventListener() {}
      removeEventListener() {}
      addListener() {}
      removeListener() {}
      dispatchEvent() { return false; }
    }
    window.matchMedia = function (query) {
      if (typeof query === "string" && query.length >= 24) {
        if (query === "(prefers-reduced-motion: reduce)") {
          if (!isRawUiLive()) return new ReducedMotionMQL(true, query);
        } else if (query === "(prefers-reduced-motion: no-preference)") {
          if (!isRawUiLive()) return new ReducedMotionMQL(false, query);
        } else if (query.indexOf("motion") !== -1 || query.indexOf("MOTION") !== -1) {
          const m = REDUCED_MOTION_RE.exec(query);
          if (m && !isRawUiLive()) {
            return new ReducedMotionMQL(m[1].charCodeAt(0) === 114 || m[1].charCodeAt(0) === 82, query);
          }
        }
      }
      return origMatchMedia(query);
    };
  }

  const CLEARCUT_SLEEP_BODY = ")]}'\n[\"86400000\"]";
  const CLEARCUT_RESP_INIT = { status: 200, statusText: "OK", headers: { "Content-Type": "application/json; charset=utf-8" } };
  const NO_CONTENT_RESP_INIT = { status: 204, statusText: "No Content" };
  let clearcutSleepBytes = null;
  const getClearcutArrayBuffer = () => {
    if (!clearcutSleepBytes && typeof TextEncoder === "function") {
      clearcutSleepBytes = new TextEncoder().encode(CLEARCUT_SLEEP_BODY);
    }
    return clearcutSleepBytes ? clearcutSleepBytes.slice().buffer : new ArrayBuffer(0);
  };

  // Tri-state URL classification: 0 = allow, 1 = block (204), 2 = Clearcut sleep (200)
  // Keep wildcard-subdomain rules separate so V8 Irregexp compiles ABS_EXACT_RE without backtracking prefixes.
  const ABS_EXACT_RE =
    /^(?:https?:)?\/\/(?:play\.google(?:apis)?\.com\/log(?:[/?#]|$)|(?:www\.)?google\.com\/(?:(?:log|gen_204|generate_204)(?:[/?#]|$)|pagead\/|ccm\/collect|tools\/feedback\/)|(?:www\.)?google\.fr\/pagead\/|gemini\.google\.com\/(?:gen_204|generate_204|(?:u\/\d+\/)?_\/BardChatUi\/(?:cspreport|jserror))(?:[/?#]|$)|firebaselogging(?:-pa)?\.googleapis\.com(?:[/?#]|$)|clientmetrics-pa\.googleapis\.com(?:[/?#]|$)|clienttracing-pa\.(?:clients6\.google|googleapis)\.com(?:[/?#]|$)|clients1\.google\.com\/generate_204(?:[/?#]|$)|scone-pa\.clients6\.google\.com(?:[/?#]|$)|feedback(?:-pa\.clients6\.google\.com|\.googleusercontent\.com)(?:[/?#]|$)|www\.gstatic\.com\/(?:feedback|uservoice)\/|support\.google\.com\/(?:inapp|inproduct_help)\/|ogs\.google\.com\/(?:u\/\d+\/)?widget\/app(?:[/?#]|$)|csp\.withgoogle\.com(?:[/?#]|$)|analytics\.google\.com(?:[/?#]|$)|adservice\.google\.com(?:[/?#]|$)|ogads-pa\.clients6\.google\.com(?:[/?#]|$))/i;
  const ABS_SUBDOMAIN_RE =
    /^(?:https?:)?\/\/(?:[^/?#]+\.)?(?:(?:google-analytics|googletagmanager|googletagservices|googlesyndication|googleadservices)\.com(?:[/?#]|$)|doubleclick\.net(?:[/?#]|$)|gstatic\.com\/uservoice\/)/i;
  const REL_BLOCK_RE = /^\/(?:gen_204|generate_204|(?:u\/\d+\/)?_\/BardChatUi\/(?:cspreport|jserror))(?:[/?#]|$)/i;
  const CLEARCUT_LOG_RE = /^(?:https?:)?\/\/(?:play\.google(?:apis)?\.com|(?:www\.)?google\.com)\/log(?:[/?#]|$)/i;

  const toUrlString = (v) => (typeof v === "string" ? v : v ? String(v) : "");

  const isClearcutBlocked = (url) => {
    const h = url.charCodeAt(0) === 47 ? 2 : url.charCodeAt(4) === 58 ? 7 : 8;
    const ch = url.charCodeAt(h) | 32;
    return (ch === 112 || ch === 119 || ch === 103) && CLEARCUT_LOG_RE.test(url);
  };

  const classifyUrl = (url) => {
    if (typeof url !== "string" || url.length < 8) return 0;
    const c0 = url.charCodeAt(0);
    if (c0 === 104 || c0 === 72) {
      if (url.startsWith("https://gemini.google.com/_/BardChatUi/data/")) return 0;
      if (ABS_EXACT_RE.test(url)) return isClearcutBlocked(url) ? 2 : 1;
      return ABS_SUBDOMAIN_RE.test(url) ? 1 : 0;
    }
    if (c0 === 47) {
      if (url.charCodeAt(1) !== 47) {
        if (url.startsWith("/_/BardChatUi/data/")) return 0;
        return REL_BLOCK_RE.test(url) ? 1 : 0;
      }
      if (ABS_EXACT_RE.test(url)) return isClearcutBlocked(url) ? 2 : 1;
      return ABS_SUBDOMAIN_RE.test(url) ? 1 : 0;
    }
    return 0;
  };

  if (typeof navigator.sendBeacon === "function") {
    const origBeacon = navigator.sendBeacon;
    navigator.sendBeacon = function (url, data) {
      if (classifyUrl(typeof url === "string" ? url : url ? String(url) : "") !== 0) return true;
      return data === undefined ? origBeacon.call(this, url) : origBeacon.call(this, url, data);
    };
  }

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === "string" ? input : !input ? "" : typeof input.url === "string" ? input.url : typeof input.href === "string" ? input.href : toUrlString(input);
      const cls = classifyUrl(url);
      if (cls !== 0) {
        return Promise.resolve(
          cls === 2
            ? new Response(CLEARCUT_SLEEP_BODY, CLEARCUT_RESP_INIT)
            : new Response(null, NO_CONTENT_RESP_INIT)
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
      const cls = classifyUrl(u);
      if (cls !== 0) {
        if (prev) clearShadowedXhr(this);
        else if (typeof origAbort === "function" && this.readyState !== 0 && this.readyState !== 4) {
          try { origAbort.call(this); } catch (_) {}
        }
        blockedXhrs.set(this, {
          aborted: false,
          done: false,
          sync: arguments.length >= 3 && async === false,
          clearcut: cls === 2,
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
          if (classifyUrl(toUrlString(val)) !== 0) {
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
