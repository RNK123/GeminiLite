"use strict";

const NATIVE_HOST = "com.geminilite.opener";
const DEDUP_WINDOW_MS = 1500;
const MAX_RECENT_URLS = 64;
const CHILD_TAB_TTL_MS = 15000;
const AUTH_HOSTS = new Set([
  "accounts.google.com",
  "accounts.youtube.com",
  "consent.google.com",
  "ogs.google.com",
  "gds.google.com",
]);

const recentUrls = new Map();
const geminiChildTabs = new Map();
let nativeHostMissing = false;

const isGeminiPageUrl = (raw) =>
  typeof raw === "string" && (raw.startsWith("https://gemini.google.com/") || raw === "https://gemini.google.com");
const quiet = (res) => {
  if (res && typeof res.catch === "function") res.catch(() => {});
};

const MAX_URL_LEN = 4096;

function isExternalHttpUrl(raw) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_URL_LEN || isGeminiPageUrl(raw)) return false;
  if (!raw.startsWith("https://") && !raw.startsWith("http://")) return false;
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
    return h !== "gemini.google.com" && !h.endsWith(".gemini.google.com") && !AUTH_HOSTS.has(h);
  } catch (_) {
    return false;
  }
}

function pruneMapByAge(map, maxAgeMs, nowMs) {
  for (const [key, ts] of map.entries()) {
    if (nowMs - ts > maxAgeMs) map.delete(key);
  }
}

function openInBrowserTab(url, opts) {
  if (!chrome.tabs || typeof chrome.tabs.create !== "function") return;
  const createProps = { url, active: !(opts && opts.background) };
  if (opts && typeof opts.openerTabId === "number") createProps.openerTabId = opts.openerTabId;
  try {
    quiet(chrome.tabs.create(createProps));
  } catch (_) {}
}

function removeTab(tabId) {
  try {
    quiet(chrome.tabs.remove(tabId));
  } catch (_) {}
}

function openExternal(url, opts) {
  if (!isExternalHttpUrl(url)) return false;
  const nowMs = Date.now();
  if (recentUrls.size > 0) pruneMapByAge(recentUrls, DEDUP_WINDOW_MS, nowMs);
  if (recentUrls.has(url)) {
    if (!nativeHostMissing && opts && typeof opts.onNativeSuccess === "function") {
      opts.onNativeSuccess();
    }
    return true;
  }
  while (recentUrls.size >= MAX_RECENT_URLS) {
    recentUrls.delete(recentUrls.keys().next().value);
  }
  recentUrls.set(url, nowMs);

  if (nativeHostMissing) {
    if (opts && opts.fallbackToTab) openInBrowserTab(url, opts);
    return true;
  }

  try {
    const res = chrome.runtime.sendNativeMessage(NATIVE_HOST, { url });
    if (res && typeof res.then === "function") {
      res.then(
        (reply) => {
          if (reply && reply.ok === false) {
            if (opts && opts.fallbackToTab) openInBrowserTab(url, opts);
            return;
          }
          if (opts && typeof opts.onNativeSuccess === "function") opts.onNativeSuccess();
        },
        () => {
          nativeHostMissing = true;
          if (opts && opts.fallbackToTab) openInBrowserTab(url, opts);
        }
      );
    } else if (opts && typeof opts.onNativeSuccess === "function") {
      opts.onNativeSuccess();
    }
    return true;
  } catch (_) {
    nativeHostMissing = true;
    if (opts && opts.fallbackToTab) openInBrowserTab(url, opts);
    return !!(opts && opts.fallbackToTab);
  }
}

function routeTab(tabId, url) {
  if (nativeHostMissing || !isExternalHttpUrl(url)) return;
  openExternal(url, {
    fallbackToTab: false,
    onNativeSuccess: () => removeTab(tabId),
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== "openExternal") return false;
  const ok =
    !!(sender && sender.tab && isGeminiPageUrl(sender.tab.url)) &&
    openExternal(msg.url, {
      fallbackToTab: true,
      background: !!msg.background,
      openerTabId: sender && sender.tab ? sender.tab.id : undefined,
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
    if (want) {
      chrome.tabs.onUpdated.addListener(onChildTabUpdated);
      chrome.tabs.onRemoved.addListener(onChildTabRemoved);
    } else {
      if (typeof chrome.tabs.onUpdated.removeListener === "function") {
        chrome.tabs.onUpdated.removeListener(onChildTabUpdated);
      }
      if (typeof chrome.tabs.onRemoved.removeListener === "function") {
        chrome.tabs.onRemoved.removeListener(onChildTabRemoved);
      }
    }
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
    if (geminiChildTabs.size > 0) pruneMapByAge(geminiChildTabs, CHILD_TAB_TTL_MS, Date.now());
    syncChildTabListeners();
    if (geminiChildTabs.size > 0) scheduleChildTabPrune();
  }, CHILD_TAB_TTL_MS + 50);
}

function onChildTabUpdated(tabId, changeInfo, tab) {
  if (!geminiChildTabs.has(tabId)) return;
  const candidate = (changeInfo && changeInfo.url) || (tab && (tab.pendingUrl || tab.url)) || "";
  if (!candidate || candidate === "about:blank") return;
  geminiChildTabs.delete(tabId);
  syncChildTabListeners();
  routeTab(tabId, candidate);
}

function onChildTabRemoved(tabId) {
  if (!geminiChildTabs.delete(tabId)) return;
  syncChildTabListeners();
}

chrome.tabs.onCreated.addListener((tab) => {
  if (nativeHostMissing || !tab || tab.id == null || tab.openerTabId == null) return;
  const candidate = tab.pendingUrl || tab.url || "";
  if (candidate && candidate !== "about:blank" && !isExternalHttpUrl(candidate)) return;
  const nowMs = Date.now();
  if (geminiChildTabs.size > 0) {
    pruneMapByAge(geminiChildTabs, CHILD_TAB_TTL_MS, nowMs);
    syncChildTabListeners();
  }
  let handled = false;
  const handleOpener = (opener) => {
    if (handled) return;
    handled = true;
    if (!opener || !isGeminiPageUrl(opener.url)) return;
    const candidate = tab.pendingUrl || tab.url || "";
    if (!candidate || candidate === "about:blank") {
      geminiChildTabs.set(tab.id, nowMs);
      syncChildTabListeners();
      scheduleChildTabPrune();
    } else {
      routeTab(tab.id, candidate);
    }
  };
  try {
    const p = chrome.tabs.get(tab.openerTabId, (opener) => {
      if (!(chrome.runtime && chrome.runtime.lastError)) handleOpener(opener);
    });
    if (p && typeof p.then === "function") p.then(handleOpener).catch(() => {});
  } catch (_) {}
});
