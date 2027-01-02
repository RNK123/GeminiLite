"use strict";

const NATIVE_HOST = "com.geminilite.opener";
const DEDUP_WINDOW_MS = 1500;
const MAX_RECENT_URLS = 64;
const CHILD_TAB_TTL_MS = 15000;
const MAX_URL_LEN = 4096;
const AUTH_HOSTS = new Set([
  "accounts.google.com", "accounts.youtube.com",
  "consent.google.com", "ogs.google.com", "gds.google.com",
]);

const recentUrls = new Map();
const geminiChildTabs = new Map();
let nativeHostMissing = false;
const isGeminiPageUrl = (raw) =>
  typeof raw === "string" && (raw.startsWith("https://gemini.google.com/") || raw === "https://gemini.google.com");
const quiet = (res) => res?.catch?.(() => {});

function isExternalHttpUrl(raw) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_URL_LEN || isGeminiPageUrl(raw)) return false;
  if (!raw.startsWith("https://") && !raw.startsWith("http://")) return false;
  try {
    const h = new URL(raw).hostname.toLowerCase();
    return h !== "gemini.google.com" && !h.endsWith(".gemini.google.com") && !AUTH_HOSTS.has(h);
  } catch (_) {
    return false;
  }
}

function pruneMapByAge(map, maxAgeMs, nowMs) {
  if (map.size === 0) return;
  for (const [key, ts] of map) {
    if (nowMs - ts > maxAgeMs) map.delete(key);
  }
}

function openInBrowserTab(url, opts) {
  if (!chrome.tabs?.create) return;
  const props = { url, active: !opts?.background };
  if (typeof opts?.openerTabId === "number") props.openerTabId = opts.openerTabId;
  try { quiet(chrome.tabs.create(props)); } catch (_) {}
}

function openExternal(url, opts) {
  if (!isExternalHttpUrl(url)) return false;
  const nowMs = Date.now();
  pruneMapByAge(recentUrls, DEDUP_WINDOW_MS, nowMs);
  if (recentUrls.has(url)) {
    if (!nativeHostMissing) opts?.onNativeSuccess?.();
    return true;
  }
  while (recentUrls.size >= MAX_RECENT_URLS) recentUrls.delete(recentUrls.keys().next().value);
  recentUrls.set(url, nowMs);

  if (nativeHostMissing) {
    if (opts?.fallbackToTab) openInBrowserTab(url, opts);
    return true;
  }
  try {
    const res = chrome.runtime.sendNativeMessage(NATIVE_HOST, { url });
    if (typeof res?.then === "function") {
      res.then(
        (reply) => {
          if (reply?.ok === false) { if (opts?.fallbackToTab) openInBrowserTab(url, opts); }
          else opts?.onNativeSuccess?.();
        },
        () => {
          nativeHostMissing = true;
          if (opts?.fallbackToTab) openInBrowserTab(url, opts);
        }
      );
    } else {
      opts?.onNativeSuccess?.();
    }
    return true;
  } catch (_) {
    nativeHostMissing = true;
    if (opts?.fallbackToTab) openInBrowserTab(url, opts);
    return !!opts?.fallbackToTab;
  }
}

function routeTab(tabId, url) {
  if (nativeHostMissing || !isExternalHttpUrl(url)) return;
  openExternal(url, {
    fallbackToTab: false,
    onNativeSuccess: () => { try { quiet(chrome.tabs.remove(tabId)); } catch (_) {} },
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "openExternal") return false;
  const ok = !!isGeminiPageUrl(sender?.tab?.url) && openExternal(msg.url, {
    fallbackToTab: true,
    background: !!msg.background,
    openerTabId: sender?.tab?.id,
  });
  sendResponse({ ok });
  return false;
});

let trackingChildTabs = false;
let childTabPruneTimer = null;

function syncChildTabListeners() {
  const want = geminiChildTabs.size > 0;
  if (want !== trackingChildTabs) {
    trackingChildTabs = want;
    const op = want ? "addListener" : "removeListener";
    chrome.tabs.onUpdated[op]?.(onChildTabUpdated);
    chrome.tabs.onRemoved[op]?.(onChildTabRemoved);
  }
  if (!want && childTabPruneTimer !== null && typeof clearTimeout === "function") {
    clearTimeout(childTabPruneTimer);
    childTabPruneTimer = null;
  }
}

function scheduleChildTabPrune() {
  if (childTabPruneTimer !== null || typeof setTimeout !== "function") return;
  childTabPruneTimer = setTimeout(() => {
    childTabPruneTimer = null;
    pruneMapByAge(geminiChildTabs, CHILD_TAB_TTL_MS, Date.now());
    syncChildTabListeners();
    if (geminiChildTabs.size > 0) scheduleChildTabPrune();
  }, CHILD_TAB_TTL_MS + 50);
}

function onChildTabUpdated(tabId, changeInfo, tab) {
  const candidate = geminiChildTabs.has(tabId) ? changeInfo?.url || tab?.pendingUrl || tab?.url || "" : "";
  if (!candidate || candidate === "about:blank") return;
  geminiChildTabs.delete(tabId);
  syncChildTabListeners();
  routeTab(tabId, candidate);
}

function onChildTabRemoved(tabId) {
  if (geminiChildTabs.delete(tabId)) syncChildTabListeners();
}

chrome.tabs.onCreated.addListener((tab) => {
  if (nativeHostMissing || tab?.id == null || tab.openerTabId == null) return;
  const candidate = tab.pendingUrl || tab.url || "";
  if (candidate && candidate !== "about:blank" && !isExternalHttpUrl(candidate)) return;
  const nowMs = Date.now();
  pruneMapByAge(geminiChildTabs, CHILD_TAB_TTL_MS, nowMs);
  syncChildTabListeners();
  let handled = false;
  const handleOpener = (opener) => {
    if (handled || (handled = true, !isGeminiPageUrl(opener?.url))) return;
    if (candidate && candidate !== "about:blank") return routeTab(tab.id, candidate);
    geminiChildTabs.set(tab.id, nowMs);
    syncChildTabListeners();
    scheduleChildTabPrune();
  };
  try {
    const p = chrome.tabs.get(tab.openerTabId, (opener) => {
      if (!chrome.runtime?.lastError) handleOpener(opener);
    });
    p?.then?.(handleOpener)?.catch?.(() => {});
  } catch (_) {}
});
