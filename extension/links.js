(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  const AUTH_HOSTS = new Set([
    "accounts.google.com", "accounts.youtube.com",
    "consent.google.com", "ogs.google.com", "gds.google.com",
  ]);
  const isAnchor = (n) => n?.nodeType === 1 && n.tagName === "A" && typeof n.getAttribute === "function";

  const resolveExternalUrl = (raw) => {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) return null;
    const c0 = trimmed.charCodeAt(0);
    if (c0 === 35 || (c0 === 47 && trimmed.charCodeAt(1) !== 47)) return null;
    try {
      const u = new URL(trimmed, location.href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      const h = u.hostname.toLowerCase();
      return h === "gemini.google.com" || h.endsWith(".gemini.google.com") || AUTH_HOSTS.has(h) ? null : u.href;
    } catch (_) {
      return null;
    }
  };

  const sendOpenExternal = (url, background = false) => {
    if (!url || typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
    try {
      const msg = background ? { type: "openExternal", url, background: true } : { type: "openExternal", url };
      chrome.runtime.sendMessage(msg)?.catch?.(() => {});
    } catch (_) {}
  };

  const findAnchor = (e) => {
    const t = e.target;
    if (!t || t.nodeType !== 1) return null;
    if (isAnchor(t)) return t;
    if (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable) return null;
    const useComposed =
      !!t.shadowRoot || t.parentElement === undefined || (typeof t.getRootNode === "function" && t.getRootNode() !== document);
    if (useComposed) {
      for (const n of e.composedPath?.() || []) {
        if (isAnchor(n)) return n;
      }
    }
    for (let cur = t.parentElement; cur?.nodeType === 1; cur = cur.parentElement) {
      if (isAnchor(cur)) return cur;
    }
    return null;
  };

  const onLinkClick = (e) => {
    if (!e || e.defaultPrevented || e.altKey) return;
    if ((e.type === "click" && e.button !== 0) || (e.type === "auxclick" && e.button !== 1)) return;
    const anchor = findAnchor(e);
    const externalUrl = anchor && !anchor.hasAttribute?.("download") ? resolveExternalUrl(anchor.getAttribute("href")) : null;
    if (!externalUrl) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    e.stopImmediatePropagation?.();
    sendOpenExternal(externalUrl, e.type === "auxclick" || !!e.ctrlKey || !!e.metaKey);
  };

  document.addEventListener("click", onLinkClick, true);
  document.addEventListener("auxclick", onLinkClick, true);
  window.addEventListener("message", (e) => {
    if (e?.source === window && e.origin === location.origin && e.data?.__glOpenExternal === 1 && typeof e.data.url === "string") {
      sendOpenExternal(resolveExternalUrl(e.data.url));
    }
  });
})();
