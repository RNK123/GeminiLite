(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  const AUTH_HOSTS = new Set([
    "accounts.google.com",
    "accounts.youtube.com",
    "consent.google.com",
    "ogs.google.com",
    "gds.google.com",
  ]);

  const resolveExternalUrl = (raw) => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const c0 = trimmed.charCodeAt(0);
    // O(1) zero-allocation fast-path for hash fragments and same-origin relative routes (/app/..., /gem/...)
    if (c0 === 35 /* '#' */ || (c0 === 47 /* '/' */ && trimmed.charCodeAt(1) !== 47)) return null;
    try {
      const u = new URL(trimmed, location.href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      const h = u.hostname.toLowerCase();
      if (h === "gemini.google.com" || h.endsWith(".gemini.google.com") || AUTH_HOSTS.has(h)) return null;
      return u.href;
    } catch (_) {
      return null;
    }
  };

  const sendOpenExternal = (url, background = false) => {
    if (!url || typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.sendMessage !== "function") return;
    try {
      const msg = background ? { type: "openExternal", url, background: true } : { type: "openExternal", url };
      const res = chrome.runtime.sendMessage(msg);
      if (res && typeof res.catch === "function") res.catch(() => {});
    } catch (_) {}
  };

  const findAnchor = (e) => {
    const t = e.target;
    if (t && t.nodeType === 1) {
      const tag = t.tagName;
      if (tag === "A" && typeof t.getAttribute === "function") return t;
      if (tag === "TEXTAREA" || tag === "INPUT" || t.isContentEditable) return null;
      const useComposed =
        !!t.shadowRoot ||
        t.parentElement === undefined ||
        (typeof t.getRootNode === "function" && t.getRootNode() !== document);
      if (!useComposed) {
        for (let cur = t.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
          if (cur.tagName === "A" && typeof cur.getAttribute === "function") return cur;
        }
        return null;
      }
    }
    const path = typeof e.composedPath === "function" ? e.composedPath() : null;
    if (path) {
      for (let i = 0; i < path.length; i++) {
        const n = path[i];
        if (n && n.nodeType === 1 && n.tagName === "A" && typeof n.getAttribute === "function") return n;
      }
    }
    for (let cur = t; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.tagName === "A" && typeof cur.getAttribute === "function") return cur;
    }
    return null;
  };

  const onLinkClick = (e) => {
    if (!e || e.defaultPrevented || e.altKey) return;
    if ((e.type === "click" && e.button !== 0) || (e.type === "auxclick" && e.button !== 1)) return;
    const anchor = findAnchor(e);
    if (!anchor || (typeof anchor.hasAttribute === "function" && anchor.hasAttribute("download"))) return;
    const externalUrl = resolveExternalUrl(anchor.getAttribute("href"));
    if (!externalUrl) return;
    if (typeof e.preventDefault === "function") e.preventDefault();
    if (typeof e.stopPropagation === "function") e.stopPropagation();
    if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
    sendOpenExternal(externalUrl, e.type === "auxclick" || !!e.ctrlKey || !!e.metaKey);
  };

  document.addEventListener("click", onLinkClick, true);
  document.addEventListener("auxclick", onLinkClick, true);
  window.addEventListener("message", (e) => {
    if (!e || e.source !== window || e.origin !== location.origin) return;
    if (!e.data || e.data.__glOpenExternal !== 1 || typeof e.data.url !== "string") return;
    sendOpenExternal(resolveExternalUrl(e.data.url));
  });
})();
