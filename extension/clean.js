(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;
  const R = globalThis.__glCleanRules;
  if (!R) return;

  const {
    ALWAYS_HIDE_NAV_TAGS, INPUT_TAGS, GET_APP_CLASSES,
    NAV_ROOT_SEL, HEADER_SEL, MENU_PANEL_SEL, MENU_ITEM_SEL, DISCLAIMER_SEL, DISCLAIMER_OR_INPUT_SEL,
    GOOGLE_APPS_RE, GOOGLE_ACCOUNT_RE, PROTECT_TESTIDS, HIDE_LABELS, HIDE_NON_SETTINGS_MENU_LABELS,
    CONV_HREF_RE, HEADER_UPSELL_RE, SETTINGS_SIGNATURE_RE, SETTINGS_KEEP_RE, PROTECT_LABEL_RE,
    HIDE_META_RE, HIDE_TESTID_RE, HIDE_HREF_RE, LOCATION_BTN_RE, LOCATION_STOP_RE, DISCLAIMER_TEXT_RE,
    SPINE_OBS_OPTS, SUBTREE_OBS_OPTS, ICON_HIDE, ICON_PROTECT,
    hasClass, hasAnyClass, isIconClass, isRippleOrDecor, isNavRoot, isHeaderEl, isNavItem, isNavRow,
    isMenuPanel, isZoneSubtreeRoot, isSpineStopNode, isOwnedByPanel, findMenuItemHost, isProtectedMenuItem,
    hasDirectInputChild, isSkipNode, isOverlayNoise, findGoogleAppsHost, findUpsellHost,
    isDisclaimerNode, isLocationNode, hashInt, hashStr, fastTextSig, getShortText, getCleanLabel,
    topLevelNodes, inspectRow, readHrefAttr
  } = R;

  let cachedDocEl = document.documentElement;
  const docEl = () => cachedDocEl || (cachedDocEl = document.documentElement);
  const isRawUi = () => !!docEl()?.classList.contains("gl-raw-ui");

  const state = {
    cachedOverlay: null, cachedHeader: null, cachedSidenav: null,
    cachedInputEl: null, cachedInputParent: null,
    mainObs: null, scopedTextObs: null, inputReadyObs: null, inputReadyObsTarget: null
  };

  const hiddenEls = new WeakSet(), observedTextRoots = new WeakSet(), observedSpine = new WeakSet(), observedSubtrees = new WeakSet();
  const navSigCache = new WeakMap(), headerSigCache = new WeakMap(), disclaimerSigCache = new WeakMap(), menuSigCache = new WeakMap();
  const navStack = [], spineStack = [], menuEntries = [], menuHostMap = new Map();
  const navBatch = [], headerBatch = [], walkPath = [];
  const navBatchSet = new Set(), headerBatchSet = new Set();
  const zoneCache = new Map(), matchedCache = new Map();
  const mutFlags = { overlay: false, disclaimer: false };

  const ZONE_OTHER = 0, ZONE_SKIP = 1, ZONE_OVERLAY = 2, ZONE_NAV = 3, ZONE_HEADER = 4, ZONE_DISCLAIMER = 5;
  let domDirty = false, ssrPlaceholderDone = false, observerStarted = false;
  let foundAnchorHref = "", zoneMatchedEl = null, navBatchParent = null, navBatchUniform = true;

  const isHidden = (el) => hiddenEls.has(el);
  const hideEl = (el) => {
    if (!el || hiddenEls.has(el)) return;
    hiddenEls.add(el);
    if (el.getAttribute("data-gl-hidden") !== "1") el.setAttribute("data-gl-hidden", "1");
  };

  function syncInputReady(inp) {
    if (isRawUi() || inp?.nodeType !== 1 || inp.tagName !== "INPUT-AREA-V2" || inp.isConnected === false) return false;
    if (!inp.classList?.contains("gl-input-ready")) {
      if (typeof inp.querySelector !== "function" || !inp.querySelector('rich-textarea, [contenteditable="true"]')) return false;
      inp.classList?.add?.("gl-input-ready");
    }
    docEl()?.classList?.add?.("gl-input-ready");
    ssrPlaceholderDone = true;
    return true;
  }

  function disconnectInputReadyObs() {
    if (!state.inputReadyObs) return;
    try { state.inputReadyObs.disconnect(); } catch (_) {}
    state.inputReadyObs = state.inputReadyObsTarget = null;
  }

  function ensureInputReady(inp) {
    if (inp?.nodeType !== 1 || inp.tagName !== "INPUT-AREA-V2") return false;
    if (syncInputReady(inp)) {
      if (state.inputReadyObsTarget === inp) disconnectInputReadyObs();
      return true;
    }
    if (isRawUi() || inp.isConnected === false || typeof MutationObserver !== "function") return false;
    if (state.inputReadyObsTarget === inp && state.inputReadyObs) return false;
    disconnectInputReadyObs();
    const obs = new MutationObserver(() => {
      if (inp.isConnected !== false && !syncInputReady(inp)) return;
      if (state.inputReadyObs === obs) disconnectInputReadyObs();
      else try { obs.disconnect(); } catch (_) {}
    });
    state.inputReadyObs = obs;
    state.inputReadyObsTarget = inp;
    try { obs.observe(inp, { childList: true, subtree: true }); } catch (_) { disconnectInputReadyObs(); }
    return false;
  }

  const resetInputRef = () => {
    state.cachedInputEl = null;
    disconnectInputReadyObs();
    docEl()?.classList?.remove?.("gl-input-ready");
  };

  function pruneDisconnectedRefs() {
    if (state.cachedOverlay && !state.cachedOverlay.isConnected) state.cachedOverlay = null;
    if (state.cachedHeader && !state.cachedHeader.isConnected) state.cachedHeader = null;
    if (state.cachedSidenav && !state.cachedSidenav.isConnected) state.cachedSidenav = null;
    if (state.cachedInputEl && !state.cachedInputEl.isConnected) resetInputRef();
    if (state.inputReadyObs && (!state.inputReadyObsTarget || !state.inputReadyObsTarget.isConnected)) disconnectInputReadyObs();
    if (state.cachedInputParent && !state.cachedInputParent.isConnected) state.cachedInputParent = null;
  }

  const TEXT_OBS_OPTS = { characterData: true, subtree: true };
  function observeOnce(obs, set, el, opts) {
    if (!obs || el?.nodeType !== 1 || set.has(el)) return;
    set.add(el);
    try { obs.observe(el, opts); } catch (_) {}
  }
  const observeTextRoot = (el) => observeOnce(state.scopedTextObs, observedTextRoots, el, TEXT_OBS_OPTS);
  const observeSubtree = (el) => observeOnce(state.mainObs, observedSubtrees, el, SUBTREE_OBS_OPTS);
  const observeZone = (el) => { observeSubtree(el); observeTextRoot(el); };

  const coreShellReady = () =>
    !!(state.cachedHeader?.isConnected && state.cachedSidenav?.isConnected && state.cachedOverlay?.isConnected && state.cachedInputEl?.isConnected);

  // Shallow observers on shell nodes only; stop before chat/streaming subtrees.
  function attachShellObservers(root) {
    const obs = state.mainObs;
    if (!obs || root?.nodeType !== 1 || (root === docEl() && coreShellReady())) return;
    spineStack.length = 0;
    spineStack.push(root);
    let budget = 256;
    try {
      while (spineStack.length > 0 && --budget >= 0) {
        const el = spineStack.pop();
        if (el?.nodeType !== 1 || isHidden(el) || isSpineStopNode(el) || observedSubtrees.has(el)) continue;
        if (isZoneSubtreeRoot(el)) { observeSubtree(el); continue; }
        observeOnce(obs, observedSpine, el, SPINE_OBS_OPTS);
        for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
          if (!observedSubtrees.has(c) && !isHidden(c) && !isSpineStopNode(c)) spineStack.push(c);
        }
      }
    } finally {
      spineStack.length = 0;
    }
  }

  function resolveNavRow(el) {
    let row = null;
    foundAnchorHref = "";
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (isHidden(cur) || isSkipNode(cur)) return null;
      if (cur.tagName === "A") {
        const h = cur.getAttribute("href") || "";
        if (CONV_HREF_RE.test(h)) return null;
        if (!foundAnchorHref && h) foundAnchorHref = h;
      }
      if (!row && isNavRow(cur)) row = cur;
      if (isNavRoot(cur)) break;
    }
    return row || el;
  }

  function findEnclosingNavHost(el) {
    let fallbackItem = null;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (isHidden(cur) || isSkipNode(cur)) return null;
      if (isNavRow(cur)) return cur;
      if (!fallbackItem && isNavItem(cur)) fallbackItem = cur;
      if (isNavRoot(cur)) break;
    }
    return fallbackItem;
  }

  function processNavEl(el) {
    if (isHidden(el)) return true;
    const row = resolveNavRow(el);
    if (!row) return false;
    if (ALWAYS_HIDE_NAV_TAGS.has(el.tagName) || ALWAYS_HIDE_NAV_TAGS.has(row.tagName) || hasAnyClass(el.classList, GET_APP_CLASSES) || hasAnyClass(row.classList, GET_APP_CLASSES)) {
      hideEl(row);
      return true;
    }
    const tid1 = el.getAttribute("data-test-id") || "";
    const tid2 = row !== el ? row.getAttribute("data-test-id") || "" : "";
    if (PROTECT_TESTIDS.has(tid1) || PROTECT_TESTIDS.has(tid2)) return false;
    const elAria = el.getAttribute("aria-label") || "", elTip = el.getAttribute("mattooltip") || "", elTitle = el.getAttribute("title") || "", elHref = readHrefAttr(el);
    const sig = hashInt(hashStr(hashStr(hashStr(hashStr(hashStr(hashStr(0, elAria), elTip), elTitle), elHref), tid1), tid2), fastTextSig(el));
    if (navSigCache.get(el) === sig) return false;
    navSigCache.set(el, sig);
    const { iconState, meta, href } = inspectRow(el, row, elAria, elTip, elTitle, elHref, foundAnchorHref);
    if (iconState === ICON_PROTECT) return false;
    const label = getCleanLabel(el);
    if ((label && PROTECT_LABEL_RE.test(label)) || (meta && PROTECT_LABEL_RE.test(meta)) || (href && CONV_HREF_RE.test(href))) return false;
    if (
      HIDE_LABELS.has(label) || (meta && HIDE_META_RE.test(meta)) ||
      (tid1 && HIDE_TESTID_RE.test(tid1)) || (tid2 && HIDE_TESTID_RE.test(tid2)) ||
      (href && (HIDE_HREF_RE.test(href) || href.includes("myactivity.google.com") || href.includes("labs.google") || href.includes("one.google.com/explore-plan"))) ||
      iconState === ICON_HIDE
    ) {
      hideEl(row);
      return true;
    }
    return false;
  }

  function checkLocationEl(el) {
    if (isLocationNode(el)) { hideEl(el); return true; }
    if (el.tagName !== "A" && el.tagName !== "BUTTON") return false;
    const txt = getShortText(el, 80);
    if (!txt || !LOCATION_BTN_RE.test(txt)) return false;

    let box = null;
    for (let cur = el.parentElement; cur?.nodeType === 1; cur = cur.parentElement) {
      if (isLocationNode(cur) || cur.tagName === "FOOTER") { box = cur; break; }
      if (isNavRoot(cur)) break;
    }
    if (!box) {
      box = el;
      while (box.parentElement?.tagName === "DIV") {
        const p = box.parentElement, pt = getShortText(p, 240);
        if (pt === null || p.querySelector("conversations-list, side-nav-action-button") || LOCATION_STOP_RE.test(pt)) break;
        box = p;
      }
    }
    hideEl(box);
    return true;
  }

  function walkNav(root) {
    if (root?.nodeType !== 1) return;
    navStack.length = 0;
    navStack.push(root);
    try {
      while (navStack.length > 0) {
        const el = navStack.pop();
        if (isHidden(el) || isSkipNode(el) || checkLocationEl(el) || isHidden(el)) continue;
        if (isNavItem(el) && (processNavEl(el) || isHidden(el))) continue;
        for (let c = el.lastElementChild; c; c = c.previousElementSibling) navStack.push(c);
      }
    } finally {
      navStack.length = 0;
    }
  }

  function cleanSettingsMenus() {
    if (isRawUi()) return;
    if (!state.cachedOverlay?.isConnected) state.cachedOverlay = document.querySelector(".cdk-overlay-container");
    const overlay = state.cachedOverlay;
    if (overlay) observeZone(overlay);
    const panels = overlay ? (overlay.childElementCount === 0 ? null : overlay.querySelectorAll(MENU_PANEL_SEL)) : document.querySelectorAll(MENU_PANEL_SEL);
    if (!panels?.length) return;

    for (let p = 0; p < panels.length; p++) {
      const panel = panels[p], pSig = hashInt(panel.childElementCount, fastTextSig(panel));
      if (menuSigCache.get(panel) === pSig) continue;
      const rawItems = panel.querySelectorAll(MENU_ITEM_SEL);
      if (rawItems.length === 0) continue;
      menuSigCache.set(panel, pSig);

      menuEntries.length = 0;
      menuHostMap.clear();
      try {
        for (let i = 0; i < rawItems.length; i++) {
          const item = rawItems[i];
          const direct = item.parentElement === panel && (item.tagName === "BUTTON" || item.tagName === "A");
          if (!direct && !isOwnedByPanel(item, panel)) continue;
          const host = direct ? item : findMenuItemHost(item, panel);
          const isProt = isProtectedMenuItem(item, host);
          let entry = menuHostMap.get(host);
          if (entry) { if (isProt) entry.protected = true; }
          else { entry = { host, protected: isProt, label: undefined }; menuHostMap.set(host, entry); menuEntries.push(entry); }
        }
        if (menuEntries.length === 0) continue;

        let isSettingsMenu = false;
        for (let i = 0; i < menuEntries.length; i++) {
          const lbl = (menuEntries[i].label = getCleanLabel(menuEntries[i].host));
          if (SETTINGS_SIGNATURE_RE.test(lbl)) { isSettingsMenu = true; break; }
        }
        for (let i = 0; i < menuEntries.length; i++) {
          const entry = menuEntries[i];
          if (entry.protected) continue;
          const lbl = entry.label !== undefined ? entry.label : getCleanLabel(entry.host);
          if (isSettingsMenu ? !SETTINGS_KEEP_RE.test(lbl) : HIDE_NON_SETTINGS_MENU_LABELS.has(lbl)) hideEl(entry.host);
        }
        if (isSettingsMenu && rawItems.length !== panel.childElementCount) {
          const dividers = panel.querySelectorAll("mat-divider, .mat-divider, hr");
          for (let d = 0; d < dividers.length; d++) {
            if (isOwnedByPanel(dividers[d], panel)) hideEl(dividers[d]);
          }
        }
      } finally {
        menuEntries.length = 0;
        menuHostMap.clear();
      }
    }
  }

  function scanDisclaimerSiblings(container, skipChild, allowEmptyObserve) {
    for (let c = container.firstElementChild; c; c = c.nextElementSibling) {
      if (c === skipChild || isHidden(c) || isSkipNode(c)) continue;
      const tag = c.tagName;
      if (tag === "INFINITE-SCROLLER" || tag === "CHAT-WINDOW-CONTENT" || tag === "MAIN" || hasClass(c, "chat-history") || hasClass(c, "chat-container")) continue;
      const sig = fastTextSig(c);
      if (disclaimerSigCache.get(c) === sig) continue;
      if (c.querySelector('textarea, [contenteditable="true"], input-area-v2, model-response, user-query, infinite-scroller')) {
        disclaimerSigCache.set(c, sig);
        continue;
      }
      const txt = getShortText(c, 260);
      disclaimerSigCache.set(c, sig);
      if (txt === null) continue;
      if (allowEmptyObserve || (txt.length > 0 && c.childElementCount <= 4)) observeTextRoot(c);
      if (txt && DISCLAIMER_TEXT_RE.test(txt)) hideEl(c);
    }
  }

  function cleanDisclaimer(fullDoc) {
    if (isRawUi()) return;
    if (fullDoc) {
      const explicit = document.querySelectorAll(DISCLAIMER_SEL);
      for (let i = 0; i < explicit.length; i++) hideEl(explicit[i]);
    }
    let inp = state.cachedInputEl;
    if (inp && !inp.isConnected) { resetInputRef(); inp = null; }
    if (!inp || inp.tagName === "INPUT-CONTAINER") {
      inp = document.querySelector("input-area-v2") || inp || document.querySelector("input-container");
      if (!inp) return;
      state.cachedInputEl = inp;
    }
    ensureInputReady(inp);
    let child = inp, container = inp.parentElement;
    if (!container) return;
    state.cachedInputParent = container;
    for (let hop = 0; hop < 3 && container?.nodeType === 1; hop++) {
      if (!observedSpine.has(container) && !observedSubtrees.has(container)) attachShellObservers(container);
      const tag = container.tagName;
      scanDisclaimerSiblings(container, child, tag === "INPUT-GRADIENT" || tag === "INPUT-CONTAINER");
      if (tag !== "INPUT-GRADIENT" && tag !== "INPUT-CONTAINER") break;
      child = container;
      container = container.parentElement;
    }
  }

  function hasHiddenStrictAncestor(el, stopAt) {
    for (let cur = el.parentElement; cur?.nodeType === 1; cur = cur.parentElement) {
      if (isHidden(cur)) return true;
      if (cur === stopAt) break;
    }
    return false;
  }

  function cleanHeader(scope) {
    if (isRawUi()) return;
    if (state.cachedHeader && !state.cachedHeader.isConnected) state.cachedHeader = null;
    const root = scope?.nodeType === 1 ? scope : document;
    let hdrs = null;
    if (root !== document) {
      for (let cur = root; cur?.nodeType === 1; cur = cur.parentElement) {
        if (isHeaderEl(cur)) { hdrs = [cur]; break; }
      }
    }
    if (!hdrs && root.querySelectorAll) hdrs = root.querySelectorAll(HEADER_SEL);
    if (!hdrs?.length) return;

    state.cachedHeader = hdrs[0];
    for (let i = 0; i < hdrs.length; i++) {
      const hdr = hdrs[i];
      observeZone(hdr);
      const btns = hdr.querySelectorAll("a, button");
      for (let j = 0; j < btns.length; j++) {
        const btn = btns[j], aria = (btn.getAttribute("aria-label") || "").toLowerCase();
        if (aria && GOOGLE_ACCOUNT_RE.test(aria)) continue;
        if (aria && GOOGLE_APPS_RE.test(aria)) {
          if (!hasHiddenStrictAncestor(btn, hdr)) hideEl(findGoogleAppsHost(btn));
          continue;
        }
        if (isHidden(btn)) continue;
        const sig = hashInt(hashStr(0, aria), fastTextSig(btn));
        if (headerSigCache.get(btn) === sig) continue;
        headerSigCache.set(btn, sig);
        if (btn.tagName === "A" && (btn.getAttribute("href") || "").includes("accounts.google.com")) continue;
        if (HEADER_UPSELL_RE.test(getCleanLabel(btn))) hideEl(findUpsellHost(btn));
      }
    }
  }

  window.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || !e.shiftKey || e.altKey || (e.key !== "U" && e.key !== "u")) return;
    e.preventDefault();
    const de = docEl();
    if (!de) return;
    const isRaw = de.classList.toggle("gl-raw-ui");
    try { localStorage.setItem("gl_raw_ui", isRaw ? "1" : "0"); } catch (_) {}
    if (!isRaw) fullPass();
  }, true);

  function cleanAllNavs() {
    const roots = topLevelNodes(document.querySelectorAll(NAV_ROOT_SEL));
    if (roots.length > 0 && !state.cachedSidenav?.isConnected) state.cachedSidenav = roots[0];
    for (let i = 0; i < roots.length; i++) { observeZone(roots[i]); walkNav(roots[i]); }
  }

  function syncSsrPlaceholder(root) {
    if (ssrPlaceholderDone || root?.nodeType !== 1) return;
    const ta = root.tagName === "TEXTAREA"
      ? root
      : (hasClass(root, "initial-input-area-container") ? root : root.querySelector?.(".initial-input-area-container"))?.querySelector?.("textarea");
    if (ta?.getAttribute("placeholder") === "Demandez à Gemini") {
      ta.setAttribute("placeholder", "Demander à Gemini");
      ssrPlaceholderDone = true;
    }
  }

  function fullPass(reattach = true) {
    if (isRawUi()) return;
    domDirty = false;
    pruneDisconnectedRefs();
    if (reattach) attachShellObservers(docEl());
    syncSsrPlaceholder(docEl());
    cleanAllNavs();
    cleanSettingsMenus();
    cleanDisclaimer(true);
    cleanHeader();
  }

  function classifyTarget(el, useCache) {
    if (useCache) {
      const hit = zoneCache.get(el);
      if (hit !== undefined) { zoneMatchedEl = matchedCache.get(el) || null; return hit; }
      walkPath.length = 0;
    }
    let zone = ZONE_OTHER, matched = null;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (useCache) {
        const cached = zoneCache.get(cur);
        if (cached !== undefined) { zone = cached; matched = matchedCache.get(cur) || null; break; }
        walkPath.push(cur);
      }
      const tag = cur.tagName;
      if (isSkipNode(cur) || isHidden(cur)) { zone = ZONE_SKIP; break; }
      if (cur === state.cachedOverlay || hasClass(cur, "cdk-overlay-container")) { state.cachedOverlay = matched = cur; zone = ZONE_OVERLAY; break; }
      if (isNavRoot(cur)) { state.cachedSidenav = matched = cur; zone = ZONE_NAV; break; }
      if (cur === state.cachedHeader || isHeaderEl(cur)) { state.cachedHeader = matched = cur; zone = ZONE_HEADER; break; }
      if (tag === "INPUT-AREA-V2" || (cur === state.cachedInputEl && tag !== "INPUT-CONTAINER")) { zone = ZONE_OTHER; break; }
      if (cur === state.cachedInputParent || tag === "INPUT-GRADIENT" || tag === "INPUT-CONTAINER" || isDisclaimerNode(cur)) {
        matched = cur; zone = ZONE_DISCLAIMER; break;
      }
    }
    if (useCache) {
      for (let i = 0; i < walkPath.length; i++) {
        zoneCache.set(walkPath[i], zone);
        if (matched) matchedCache.set(walkPath[i], matched);
      }
      walkPath.length = 0;
    }
    zoneMatchedEl = matched;
    return zone;
  }

  const clearNavCacheUpTo = (fromEl, host) => {
    for (let cur = fromEl; cur?.nodeType === 1; cur = cur.parentElement) {
      navSigCache.delete(cur);
      if (cur === host) break;
    }
  };
  const hasRelevant = (nodes, ignore) => {
    for (let j = 0; j < nodes.length; j++) if (nodes[j].nodeType !== 1 || !ignore(nodes[j])) return true;
    return false;
  };
  const pushNav = (el) => {
    if (!el || isHidden(el) || navBatchSet.has(el)) return;
    navBatchSet.add(el);
    const p = el.parentElement;
    if (navBatch.length === 0) { navBatchParent = p; navBatchUniform = !!p; }
    else if (navBatchUniform && p !== navBatchParent) navBatchUniform = false;
    navBatch.push(el);
  };
  const pushHeader = (el) => {
    if (el && !isHidden(el) && !headerBatchSet.has(el)) { headerBatchSet.add(el); headerBatch.push(el); }
  };
  const queueNavHost = (target, allowSelfFallback) => {
    const host = findEnclosingNavHost(target) || (allowSelfFallback && (isNavItem(target) || isLocationNode(target)) ? target : null);
    if (host) { clearNavCacheUpTo(target, host); pushNav(host); }
  };
  const isUnattachedInputGrandchild = (target) =>
    !state.cachedInputParent?.isConnected && !!target.parentElement?.parentElement && hasDirectInputChild(target.parentElement.parentElement);

  const setInputEl = (inp) => {
    ssrPlaceholderDone = true;
    state.cachedInputEl = inp;
    ensureInputReady(inp);
  };
  const discoverRoots = (n, sel, cacheKey, pushFn) => {
    if (state[cacheKey]?.isConnected) return;
    const raw = n.querySelectorAll(sel);
    if (raw.length === 0) return;
    const tops = topLevelNodes(raw);
    state[cacheKey] = tops[0];
    for (let k = 0; k < tops.length; k++) { observeZone(tops[k]); pushFn(tops[k]); }
  };

  function handleNavAddedNodes(added, target) {
    for (let j = 0; j < added.length; j++) {
      const n = added[j];
      if (n.nodeType === 3) { queueNavHost(target, false); continue; }
      if (n.nodeType !== 1 || isHidden(n) || isSkipNode(n) || isRippleOrDecor(n)) continue;
      if (n.childElementCount > 0) pushNav(n);
      else if (isNavItem(n) || isLocationNode(n)) pushNav(n);
      else if (n.firstChild || n.tagName === "MAT-ICON" || n.tagName === "GEM-ICON" || isIconClass(n.classList)) queueNavHost(target, false);
    }
  }

  function handleOtherAddedNodes(added, target) {
    for (let j = 0; j < added.length; j++) {
      const n = added[j];
      if (n.nodeType === 3) {
        if (target?.nodeType === 1 && !mutFlags.disclaimer && isUnattachedInputGrandchild(target)) mutFlags.disclaimer = true;
        continue;
      }
      if (n.nodeType !== 1 || isHidden(n) || isSkipNode(n) || isRippleOrDecor(n)) continue;
      const tag = n.tagName;
      if (tag === "INPUT-AREA-V2") setInputEl(n);
      else if (!ssrPlaceholderDone && (tag === "TEXTAREA" || n.childElementCount > 0)) syncSsrPlaceholder(n);
      else if ((tag === "RICH-TEXTAREA" || n.getAttribute?.("contenteditable") === "true") && state.cachedInputEl?.isConnected) ensureInputReady(state.cachedInputEl);
      if (hasClass(n, "cdk-overlay-container")) { state.cachedOverlay = n; observeZone(n); mutFlags.overlay = true; continue; }
      if (isMenuPanel(n)) { observeZone(n); mutFlags.overlay = true; continue; }
      if (isNavRoot(n)) { state.cachedSidenav = n; observeZone(n); pushNav(n); continue; }
      if (isHeaderEl(n)) { state.cachedHeader = n; observeZone(n); pushHeader(n); continue; }
      if (isDisclaimerNode(n)) { hideEl(n); continue; }
      attachShellObservers(n);
      if (n.childElementCount === 0) { if (INPUT_TAGS.has(tag)) mutFlags.disclaimer = true; continue; }
      if (tag !== "INPUT-AREA-V2" && (!state.cachedInputEl?.isConnected || !state.cachedInputEl.classList?.contains("gl-input-ready"))) {
        const nestedInp = n.querySelector?.("input-area-v2");
        if (nestedInp) setInputEl(nestedInp);
      }
      if (!mutFlags.overlay && (!state.cachedOverlay?.isConnected || n.contains?.(state.cachedOverlay)) && n.querySelector(MENU_PANEL_SEL)) mutFlags.overlay = true;
      discoverRoots(n, NAV_ROOT_SEL, "cachedSidenav", pushNav);
      discoverRoots(n, HEADER_SEL, "cachedHeader", pushHeader);
      if (!mutFlags.disclaimer && (INPUT_TAGS.has(tag) || (!state.cachedInputParent?.isConnected && n.querySelector(DISCLAIMER_OR_INPUT_SEL)) || (target?.nodeType === 1 && hasDirectInputChild(target)))) {
        mutFlags.disclaimer = true;
      }
    }
  }

  function flushMutationBatches() {
    if (navBatch.length > 0) {
      try {
        const topNavs = navBatchUniform ? navBatch : topLevelNodes(navBatch);
        for (let i = 0; i < topNavs.length; i++) if (!isHidden(topNavs[i])) walkNav(topNavs[i]);
      } finally {
        navBatch.length = 0; navBatchSet.clear(); navBatchParent = null; navBatchUniform = true;
      }
    }
    if (headerBatch.length > 0) {
      try { for (let i = 0; i < headerBatch.length; i++) cleanHeader(headerBatch[i]); }
      finally { headerBatch.length = 0; headerBatchSet.clear(); }
    }
    if (mutFlags.overlay) cleanSettingsMenus();
    if (mutFlags.disclaimer) cleanDisclaimer(false);
  }

  function startObserver() {
    const de = docEl();
    if (observerStarted || !de) return;
    observerStarted = true;
    const onMutations = (mutations) => {
      if (isRawUi()) return;
      mutFlags.overlay = mutFlags.disclaimer = false;
      const useCache = mutations.length > 1;
      let lastTarget = null, lastZone = -1, lastMatched = null, sawRemoval = false;
      try {
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i], type = m.type || "childList";
          if (type === "childList" && m.removedNodes && m.removedNodes.length > 0) sawRemoval = true;
          const target = type === "characterData" ? (m.target && m.target.parentElement) : m.target;
          if (type === "characterData" && (!target || target.nodeType !== 1)) continue;
          let zone = ZONE_OTHER, matched = null;
          if (target === lastTarget) { zone = lastZone; matched = lastMatched; }
          else if (target && target.nodeType === 1) {
            zone = classifyTarget(target, useCache);
            matched = lastMatched = zoneMatchedEl;
            lastTarget = target; lastZone = zone;
          }
          if (zone === ZONE_SKIP) continue;
          const added = type === "childList" ? m.addedNodes : null;
          if (type === "childList" ? (!added || added.length === 0) : (!target || target.nodeType !== 1)) continue;
          if (zone === ZONE_OVERLAY) {
            if (type === "childList" && !hasRelevant(added, isOverlayNoise)) continue;
            if (matched) observeTextRoot(matched);
            mutFlags.overlay = true;
            continue;
          }
          if (zone === ZONE_HEADER && type === "childList" && !hasRelevant(added, isRippleOrDecor)) continue;
          domDirty = true;
          if (zone === ZONE_HEADER) { const h = matched || target; observeTextRoot(h); pushHeader(h); continue; }
          if (zone === ZONE_DISCLAIMER) { if (matched && isDisclaimerNode(matched)) hideEl(matched); mutFlags.disclaimer = true; continue; }
          if (type === "childList") {
            if (zone === ZONE_NAV) handleNavAddedNodes(added, target);
            else handleOtherAddedNodes(added, target);
          } else if (zone === ZONE_NAV) {
            queueNavHost(target, true);
          } else if (type === "attributes") {
            if (isDisclaimerNode(target)) { hideEl(target); mutFlags.disclaimer = true; }
            else if (INPUT_TAGS.has(target.tagName)) mutFlags.disclaimer = true;
            else if (m.attributeName === "aria-label") {
              const aria = target.getAttribute("aria-label") || "";
              if (aria && GOOGLE_APPS_RE.test(aria) && !GOOGLE_ACCOUNT_RE.test(aria)) hideEl(findGoogleAppsHost(target));
            }
          } else if (!mutFlags.disclaimer && isUnattachedInputGrandchild(target)) {
            mutFlags.disclaimer = true;
          }
        }
        if (sawRemoval) pruneDisconnectedRefs();
        flushMutationBatches();
      } finally {
        if (useCache) { zoneCache.clear(); matchedCache.clear(); }
      }
    };
    state.mainObs = new MutationObserver(onMutations);
    state.scopedTextObs = new MutationObserver(onMutations);
    attachShellObservers(de);
  }

  function scheduleIdlePass() {
    const run = () => {
      if (isRawUi()) return;
      pruneDisconnectedRefs();
      if (domDirty || !state.cachedHeader || !state.cachedInputParent) fullPass();
    };
    if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 1500 });
    else setTimeout(run, 600);
  }

  const boot = (reattach) => { startObserver(); fullPass(reattach); scheduleIdlePass(); };
  if (document.readyState === "loading") {
    startObserver();
    document.addEventListener("DOMContentLoaded", () => boot(true), { once: true });
  } else {
    boot(false);
  }
})();
