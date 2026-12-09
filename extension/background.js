"use strict";

const NATIVE_HOST = "com.geminilite.opener";
const DEDUP_WINDOW_MS = 1500;
const CHILD_TAB_TTL_MS = 15000;
const AUTH_HOSTS = new Set(["accounts.google.com", "accounts.youtube.com", "consent.google.com", "ogs.google.com", "gds.google.com"]);

const recentUrls = new Map();
const geminiChildTabs = new Map();

const isGeminiPageUrl = (raw) => typeof raw === "string" && raw.startsWith("https://gemini.google.com/");
const quiet = (res) => { if (res && typeof res.catch === "function") res.catch(() => {}); };

function isExternalHttpUrl(raw) {
  if (typeof raw !== "string" || !raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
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

function openExternal(url) {
  if (!isExternalHttpUrl(url)) return false;
  const nowMs = Date.now();
  pruneMapByAge(recentUrls, DEDUP_WINDOW_MS, nowMs);
  if (recentUrls.has(url)) return true;
  recentUrls.set(url, nowMs);
  try {
    quiet(chrome.runtime.sendNativeMessage(NATIVE_HOST, { url }));
    return true;
  } catch (_) {
    return false;
  }
}

function routeTab(tabId, url) {
  if (isExternalHttpUrl(url)) {
    openExternal(url);
    try { quiet(chrome.tabs.remove(tabId)); } catch (_) {}
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== "openExternal") return false;
  const ok = !!(sender && sender.tab && isGeminiPageUrl(sender.tab.url)) && openExternal(msg.url);
  sendResponse({ ok });
  return false;
});

chrome.tabs.onCreated.addListener((tab) => {
  if (!tab || tab.id == null || tab.openerTabId == null) return;
  const nowMs = Date.now();
  pruneMapByAge(geminiChildTabs, CHILD_TAB_TTL_MS, nowMs);
  const handleOpener = (opener) => {
    if (!opener || !isGeminiPageUrl(opener.url)) return;
    const candidate = tab.pendingUrl || tab.url || "";
    if (!candidate || candidate === "about:blank") geminiChildTabs.set(tab.id, nowMs);
    else routeTab(tab.id, candidate);
  };
  try {
    const p = chrome.tabs.get(tab.openerTabId, (opener) => {
      if (!(chrome.runtime && chrome.runtime.lastError)) handleOpener(opener);
    });
    if (p && typeof p.then === "function") p.then(handleOpener).catch(() => {});
  } catch (_) {}
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!geminiChildTabs.has(tabId)) return;
  const candidate = (changeInfo && changeInfo.url) || (tab && (tab.pendingUrl || tab.url)) || "";
  if (!candidate || candidate === "about:blank") return;
  geminiChildTabs.delete(tabId);
  routeTab(tabId, candidate);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  geminiChildTabs.delete(tabId);
});
