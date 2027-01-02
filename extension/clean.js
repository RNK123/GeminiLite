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
  const isRawUi = () => {
    const de = docEl();
    return !!(de && de.classList.contains("gl-raw-ui"));
  };

  const state = {
    cachedOverlay: null,
    cachedHeader: null,
    cachedSidenav: null,
    cachedInputEl: null,
    cachedInputParent: null,
    mainObs: null,
    scopedTextObs: null,
    inputReadyObs: null,
    inputReadyObsTarget: null
  };

  const hiddenEls = new WeakSet();
  const navSigCache = new WeakMap();
  const headerSigCache = new WeakMap();
  const disclaimerSigCache = new WeakMap();
  const menuSigCache = new WeakMap();
  const observedTextRoots = new WeakSet();
  const observedSpine = new WeakSet();
  const observedSubtrees = new WeakSet();
  const navStack = [];
  const spineStack = [];
  const menuEntries = [];
  const menuHostMap = new Map();

  const isHidden = (el) => hiddenEls.has(el);
  const hideEl = (el) => {
    if (!el || hiddenEls.has(el)) return;
    hiddenEls.add(el);
    if (el.getAttribute("data-gl-hidden") !== "1") el.setAttribute("data-gl-hidden", "1");
  };

  function syncInputReady(inp) {
    if (isRawUi() || !inp || inp.nodeType !== 1 || inp.tagName !== "INPUT-AREA-V2" || inp.isConnected === false) return false;
    const ready = !!(inp.classList && inp.classList.contains("gl-input-ready"));
    if (!ready) {
      if (typeof inp.querySelector !== "function" || !inp.querySelector("rich-textarea, [contenteditable=\"true\"]")) return false;
      if (inp.classList && typeof inp.classList.add === "function") inp.classList.add("gl-input-ready");
    }
    const de = docEl();
    if (de && de.classList && typeof de.classList.add === "function") de.classList.add("gl-input-ready");
    ssrPlaceholderDone = true;
    return true;
  }

  function disconnectInputReadyObs() {
    if (state.inputReadyObs) {
      try { state.inputReadyObs.disconnect(); } catch (_) {}
      state.inputReadyObs = null;
      state.inputReadyObsTarget = null;
    }
  }

  function ensureInputReady(inp) {
    if (!inp || inp.nodeType !== 1 || inp.tagName !== "INPUT-AREA-V2") return false;
    if (syncInputReady(inp)) {
      if (state.inputReadyObsTarget === inp) disconnectInputReadyObs();
      return true;
    }
    if (isRawUi() || inp.isConnected === false || typeof MutationObserver !== "function") return false;
    if (state.inputReadyObsTarget === inp && state.inputReadyObs) return false;
    disconnectInputReadyObs();
    const obs = new MutationObserver(() => {
      if (inp.isConnected === false || syncInputReady(inp)) {
        try { obs.disconnect(); } catch (_) {}
        if (state.inputReadyObs === obs) {
          state.inputReadyObs = null;
          state.inputReadyObsTarget = null;
        }
      }
    });
    state.inputReadyObs = obs;
    state.inputReadyObsTarget = inp;
    try { obs.observe(inp, { childList: true, subtree: true }); } catch (_) { disconnectInputReadyObs(); }
    return false;
  }

  const resetInputRef = () => {
    state.cachedInputEl = null;
    disconnectInputReadyObs();
    const de = docEl();
    if (de && de.classList && typeof de.classList.remove === "function") de.classList.remove("gl-input-ready");
  };

  function pruneDisconnectedRefs() {
    if (state.cachedOverlay && !state.cachedOverlay.isConnected) state.cachedOverlay = null;
    if (state.cachedHeader && !state.cachedHeader.isConnected) state.cachedHeader = null;
    if (state.cachedSidenav && !state.cachedSidenav.isConnected) state.cachedSidenav = null;
    if (state.cachedInputEl && !state.cachedInputEl.isConnected) resetInputRef();
    if (state.inputReadyObs && (!state.inputReadyObsTarget || !state.inputReadyObsTarget.isConnected)) disconnectInputReadyObs();
    if (state.cachedInputParent && !state.cachedInputParent.isConnected) state.cachedInputParent = null;
  }

  function observeTextRoot(el) {
    const obs = state.scopedTextObs;
    if (!obs || !el || el.nodeType !== 1 || observedTextRoots.has(el)) return;
    observedTextRoots.add(el);
    try { obs.observe(el, { characterData: true, subtree: true }); } catch (_) {}
  }

  function observeSubtree(el) {
    const obs = state.mainObs;
    if (!obs || !el || el.nodeType !== 1 || observedSubtrees.has(el)) return;
    observedSubtrees.add(el);
    try { obs.observe(el, SUBTREE_OBS_OPTS); } catch (_) {}
  }

  function observeZone(el) {
    if (!el || el.nodeType !== 1) return;
    observeSubtree(el);
    observeTextRoot(el);
  }

  const coreShellReady = () =>
    !!(state.cachedHeader?.isConnected && state.cachedSidenav?.isConnected && state.cachedOverlay?.isConnected && state.cachedInputEl?.isConnected);

  // Shallow childList/attr observers on shell nodes only; stop before chat/streaming subtrees.
  function attachShellObservers(root) {
    const obs = state.mainObs;
    if (!obs || !root || root.nodeType !== 1) return;
    if (root === docEl() && coreShellReady()) return;
    spineStack.length = 0;
    spineStack.push(root);
    let budget = 256;
    try {
      while (spineStack.length > 0 && --budget >= 0) {
        const el = spineStack.pop();
        if (!el || el.nodeType !== 1 || isHidden(el) || isSpineStopNode(el) || observedSubtrees.has(el)) continue;
        if (isZoneSubtreeRoot(el)) { observeSubtree(el); continue; }
        if (!observedSpine.has(el)) {
          observedSpine.add(el);
          try { obs.observe(el, SPINE_OBS_OPTS); } catch (_) {}
        }
        for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
          if (!observedSubtrees.has(c) && !isHidden(c) && !isSpineStopNode(c)) spineStack.push(c);
        }
      }
    } finally {
      spineStack.length = 0;
    }
  }

  let foundAnchorHref = "";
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
    if ((tid1 && PROTECT_TESTIDS.has(tid1)) || (tid2 && PROTECT_TESTIDS.has(tid2))) return false;
    const elAria = el.getAttribute("aria-label") || "", elTip = el.getAttribute("mattooltip") || "", elTitle = el.getAttribute("title") || "", elHref = readHrefAttr(el);
    const sig = hashInt(hashStr(hashStr(hashStr(hashStr(hashStr(hashStr(0, elAria), elTip), elTitle), elHref), tid1), tid2), fastTextSig(el));
    if (navSigCache.get(el) === sig) return false;
    navSigCache.set(el, sig);
    const { iconState, meta, href } = inspectRow(el, row, elAria, elTip, elTitle, elHref, foundAnchorHref);
    if (iconState === ICON_PROTECT) return false;
    const label = getCleanLabel(el);
    if ((label && PROTECT_LABEL_RE.test(label)) || (meta && PROTECT_LABEL_RE.test(meta)) || (href && CONV_HREF_RE.test(href))) return false;
    if (HIDE_LABELS.has(label) || (meta && HIDE_META_RE.test(meta)) || (tid1 && HIDE_TESTID_RE.test(tid1)) || (tid2 && HIDE_TESTID_RE.test(tid2)) ||
      (href && (HIDE_HREF_RE.test(href) || href.includes("myactivity.google.com") || href.includes("labs.google") || href.includes("one.google.com/explore-plan"))) || iconState === ICON_HIDE) {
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
    for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (isLocationNode(cur) || cur.tagName === "FOOTER") { box = cur; break; }
      if (isNavRoot(cur)) break;
    }
    if (!box) {
      box = el;
      while (box.parentElement && box.parentElement.tagName === "DIV") {
        const p = box.parentElement;
        const pt = getShortText(p, 240);
        if (pt === null || p.querySelector("conversations-list, side-nav-action-button") || LOCATION_STOP_RE.test(pt)) {
          break;
        }
        box = p;
      }
    }
    hideEl(box);
    return true;
  }

  function walkNav(root) {
    if (!root || root.nodeType !== 1) return;
    navStack.length = 0;
    navStack.push(root);
    try {
      while (navStack.length > 0) {
        const el = navStack.pop();
        if (isHidden(el) || isSkipNode(el)) continue;
        if (checkLocationEl(el) || isHidden(el)) continue;
        if (isNavItem(el) && (processNavEl(el) || isHidden(el))) continue;
        for (let c = el.lastElementChild; c; c = c.previousElementSibling) navStack.push(c);
      }
    } finally {
      navStack.length = 0;
    }
  }

  function cleanSettingsMenus() {
    if (isRawUi()) return;
    if (!state.cachedOverlay || !state.cachedOverlay.isConnected) {
      state.cachedOverlay = document.querySelector(".cdk-overlay-container");
    }
    const overlay = state.cachedOverlay;
    if (overlay) observeZone(overlay);
    const panels = overlay
      ? overlay.childElementCount === 0
        ? null
        : overlay.querySelectorAll(MENU_PANEL_SEL)
      : document.querySelectorAll(MENU_PANEL_SEL);
    if (!panels || panels.length === 0) return;

    for (let p = 0; p < panels.length; p++) {
      const panel = panels[p];
      const pSig = hashInt(panel.childElementCount, fastTextSig(panel));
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
          if (entry) {
            if (isProt) entry.protected = true;
          } else {
            entry = { host, protected: isProt, label: undefined };
            menuHostMap.set(host, entry);
            menuEntries.push(entry);
          }
        }
        if (menuEntries.length === 0) continue;

        let isSettingsMenu = false;
        for (let i = 0; i < menuEntries.length; i++) {
          const lbl = getCleanLabel(menuEntries[i].host);
          menuEntries[i].label = lbl;
          if (SETTINGS_SIGNATURE_RE.test(lbl)) { isSettingsMenu = true; break; }
        }

        for (let i = 0; i < menuEntries.length; i++) {
          const entry = menuEntries[i];
          if (entry.protected) continue;
          const lbl = entry.label !== undefined ? entry.label : getCleanLabel(entry.host);
          if (isSettingsMenu ? !SETTINGS_KEEP_RE.test(lbl) : HIDE_NON_SETTINGS_MENU_LABELS.has(lbl)) {
            hideEl(entry.host);
          }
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
      if (
        tag === "INFINITE-SCROLLER" || tag === "CHAT-WINDOW-CONTENT" || tag === "MAIN" ||
        hasClass(c, "chat-history") || hasClass(c, "chat-container")
      ) continue;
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
    let child = inp;
    let container = inp.parentElement;
    if (!container) return;
    state.cachedInputParent = container;

    for (let hop = 0; hop < 3 && container && container.nodeType === 1; hop++) {
      if (!observedSpine.has(container) && !observedSubtrees.has(container)) attachShellObservers(container);
      const tag = container.tagName;
      scanDisclaimerSiblings(container, child, tag === "INPUT-GRADIENT" || tag === "INPUT-CONTAINER");
      if (tag !== "INPUT-GRADIENT" && tag !== "INPUT-CONTAINER") break;
      child = container;
      container = container.parentElement;
    }
  }

  function hasHiddenStrictAncestor(el, stopAt) {
    for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (isHidden(cur)) return true;
      if (cur === stopAt) break;
    }
    return false;
  }

  function cleanHeader(scope) {
    if (isRawUi()) return;
    if (state.cachedHeader && !state.cachedHeader.isConnected) state.cachedHeader = null;
    const root = scope && scope.nodeType === 1 ? scope : document;
    let hdrs = null;
    if (root !== document) {
      for (let cur = root; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (isHeaderEl(cur)) { hdrs = [cur]; break; }
      }
    }
    if (!hdrs && root.querySelectorAll) hdrs = root.querySelectorAll(HEADER_SEL);
    if (!hdrs || hdrs.length === 0) return;

    state.cachedHeader = hdrs[0];
    for (let i = 0; i < hdrs.length; i++) {
      const hdr = hdrs[i];
      observeZone(hdr);
      const btns = hdr.querySelectorAll("a, button");
      for (let j = 0; j < btns.length; j++) {
        const btn = btns[j];
        const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
        if (aria && GOOGLE_ACCOUNT_RE.test(aria)) continue;
        if (aria && GOOGLE_APPS_RE.test(aria)) {
          if (!hasHiddenStrictAncestor(btn, hdr)) hideEl(findGoogleAppsHost(btn));
          continue;
        }
        if (isHidden(btn)) continue;
        const sig = hashInt(hashStr(0, aria), fastTextSig(btn));
        if (headerSigCache.get(btn) === sig) continue;
        headerSigCache.set(btn, sig);

        const href = btn.tagName === "A" ? btn.getAttribute("href") || "" : "";
        if (href.indexOf("accounts.google.com") !== -1) continue;
        if (HEADER_UPSELL_RE.test(getCleanLabel(btn))) hideEl(findUpsellHost(btn));
      }
    }
  }

  const ZONE_OTHER = 0, ZONE_SKIP = 1, ZONE_OVERLAY = 2, ZONE_NAV = 3, ZONE_HEADER = 4, ZONE_DISCLAIMER = 5;

  let domDirty = false;
  let ssrPlaceholderDone = false;

  const navBatch = [], headerBatch = [], walkPath = [];
  const navBatchSet = new Set(), headerBatchSet = new Set();
  const zoneCache = new Map(), matchedCache = new Map();
  const mutFlags = { overlay: false, disclaimer: false };

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey && e.shiftKey && !e.altKey && (e.key === "U" || e.key === "u")) {
        e.preventDefault();
        const de = docEl();
        if (!de) return;
        const isRaw = de.classList.toggle("gl-raw-ui");
        try { localStorage.setItem("gl_raw_ui", isRaw ? "1" : "0"); } catch (_) {}
        if (!isRaw) fullPass();
      }
    },
    true
  );

  function cleanAllNavs() {
    const roots = topLevelNodes(document.querySelectorAll(NAV_ROOT_SEL));
    if (roots.length > 0 && (!state.cachedSidenav || !state.cachedSidenav.isConnected)) {
      state.cachedSidenav = roots[0];
    }
    for (let i = 0; i < roots.length; i++) {
      observeZone(roots[i]);
      walkNav(roots[i]);
    }
  }

  function syncSsrPlaceholder(root) {
    if (ssrPlaceholderDone || !root || root.nodeType !== 1) return;
    if (root.tagName === "TEXTAREA") {
      if (root.getAttribute("placeholder") === "Demandez à Gemini") {
        root.setAttribute("placeholder", "Demander à Gemini");
        ssrPlaceholderDone = true;
      }
      return;
    }
    const container = hasClass(root, "initial-input-area-container")
      ? root
      : root.querySelector && root.querySelector(".initial-input-area-container");
    const ta = container && container.querySelector && container.querySelector("textarea");
    if (ta && ta.getAttribute("placeholder") === "Demandez à Gemini") {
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

  let zoneMatchedEl = null;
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
      if (cur === state.cachedOverlay || hasClass(cur, "cdk-overlay-container")) {
        state.cachedOverlay = cur; zone = ZONE_OVERLAY; matched = cur; break;
      }
      if (isNavRoot(cur)) { state.cachedSidenav = cur; zone = ZONE_NAV; matched = cur; break; }
      if (cur === state.cachedHeader || isHeaderEl(cur)) {
        state.cachedHeader = cur; zone = ZONE_HEADER; matched = cur; break;
      }
      if (tag === "INPUT-AREA-V2" || (state.cachedInputEl && cur === state.cachedInputEl && tag !== "INPUT-CONTAINER")) {
        zone = ZONE_OTHER; break;
      }
      if (cur === state.cachedInputParent || tag === "INPUT-GRADIENT" || tag === "INPUT-CONTAINER" || isDisclaimerNode(cur)) {
        zone = ZONE_DISCLAIMER; matched = cur; break;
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
    for (let cur = fromEl; cur && cur.nodeType === 1; cur = cur.parentElement) {
      navSigCache.delete(cur);
      if (cur === host) break;
    }
  };

  const hasRelevant = (nodes, ignore) => {
    for (let j = 0; j < nodes.length; j++) {
      if (nodes[j].nodeType !== 1 || !ignore(nodes[j])) return true;
    }
    return false;
  };

  let navBatchParent = null, navBatchUniform = true;
  const pushNav = (el) => {
    if (!el || isHidden(el) || navBatchSet.has(el)) return;
    navBatchSet.add(el);
    const p = el.parentElement;
    if (navBatch.length === 0) {
      navBatchParent = p;
      navBatchUniform = !!p;
    } else if (navBatchUniform && p !== navBatchParent) {
      navBatchUniform = false;
    }
    navBatch.push(el);
  };

  const pushHeader = (el) => {
    if (el && !isHidden(el) && !headerBatchSet.has(el)) {
      headerBatchSet.add(el);
      headerBatch.push(el);
    }
  };

  const queueNavHost = (target, allowSelfFallback) => {
    const host =
      findEnclosingNavHost(target) ||
      (allowSelfFallback && (isNavItem(target) || isLocationNode(target)) ? target : null);
    if (host) {
      clearNavCacheUpTo(target, host);
      pushNav(host);
    }
  };

  const isUnattachedInputGrandchild = (target) => {
    if (state.cachedInputParent && state.cachedInputParent.isConnected) return false;
    const gp = target.parentElement && target.parentElement.parentElement;
    return !!(gp && hasDirectInputChild(gp));
  };

  function handleNavAddedNodes(added, target) {
    for (let j = 0; j < added.length; j++) {
      const n = added[j];
      if (n.nodeType === 1) {
        if (isHidden(n) || isSkipNode(n) || isRippleOrDecor(n)) continue;
        if (n.childElementCount === 0) {
          if (isNavItem(n) || isLocationNode(n)) pushNav(n);
          else if (n.firstChild || n.tagName === "MAT-ICON" || n.tagName === "GEM-ICON" || isIconClass(n.classList)) queueNavHost(target, false);
        } else {
          pushNav(n);
        }
      } else if (n.nodeType === 3) {
        queueNavHost(target, false);
      }
    }
  }

  function handleOtherAddedNodes(added, target) {
    for (let j = 0; j < added.length; j++) {
      const n = added[j];
      if (n.nodeType === 1) {
        if (isHidden(n) || isSkipNode(n) || isRippleOrDecor(n)) continue;
        const tag = n.tagName;
        if (tag === "INPUT-AREA-V2") {
          ssrPlaceholderDone = true;
          state.cachedInputEl = n;
          ensureInputReady(n);
        } else if (!ssrPlaceholderDone && (tag === "TEXTAREA" || n.childElementCount > 0)) {
          syncSsrPlaceholder(n);
        } else if (tag === "RICH-TEXTAREA" || (n.getAttribute && n.getAttribute("contenteditable") === "true")) {
          if (state.cachedInputEl && state.cachedInputEl.isConnected) ensureInputReady(state.cachedInputEl);
        }
        if (hasClass(n, "cdk-overlay-container")) {
          state.cachedOverlay = n; observeZone(n); mutFlags.overlay = true; continue;
        }
        if (isMenuPanel(n)) { observeZone(n); mutFlags.overlay = true; continue; }
        if (isNavRoot(n)) { state.cachedSidenav = n; observeZone(n); pushNav(n); continue; }
        if (isHeaderEl(n)) { state.cachedHeader = n; observeZone(n); pushHeader(n); continue; }
        if (isDisclaimerNode(n)) { hideEl(n); continue; }
        attachShellObservers(n);
        if (n.childElementCount === 0) {
          if (INPUT_TAGS.has(n.tagName)) mutFlags.disclaimer = true;
          continue;
        }
        if (
          tag !== "INPUT-AREA-V2" &&
          (!state.cachedInputEl ||
            !state.cachedInputEl.isConnected ||
            !(state.cachedInputEl.classList && state.cachedInputEl.classList.contains("gl-input-ready"))) &&
          typeof n.querySelector === "function"
        ) {
          const nestedInp = n.querySelector("input-area-v2");
          if (nestedInp) {
            ssrPlaceholderDone = true;
            state.cachedInputEl = nestedInp;
            ensureInputReady(nestedInp);
          }
        }
        if (
          !mutFlags.overlay &&
          (!state.cachedOverlay || !state.cachedOverlay.isConnected || (n.contains && n.contains(state.cachedOverlay))) &&
          n.querySelector(MENU_PANEL_SEL)
        ) {
          mutFlags.overlay = true;
        }
        if (!state.cachedSidenav || !state.cachedSidenav.isConnected) {
          const rawNavs = n.querySelectorAll(NAV_ROOT_SEL);
          if (rawNavs.length > 0) {
            const navs = topLevelNodes(rawNavs);
            state.cachedSidenav = navs[0];
            for (let k = 0; k < navs.length; k++) { observeZone(navs[k]); pushNav(navs[k]); }
          }
        }
        if (!state.cachedHeader || !state.cachedHeader.isConnected) {
          const rawHdrs = n.querySelectorAll(HEADER_SEL);
          if (rawHdrs.length > 0) {
            const hdrs = topLevelNodes(rawHdrs);
            state.cachedHeader = hdrs[0];
            for (let k = 0; k < hdrs.length; k++) { observeZone(hdrs[k]); pushHeader(hdrs[k]); }
          }
        }
        if (
          !mutFlags.disclaimer &&
          (INPUT_TAGS.has(tag) ||
            (!(state.cachedInputParent && state.cachedInputParent.isConnected) && n.querySelector(DISCLAIMER_OR_INPUT_SEL)) ||
            (target && target.nodeType === 1 && hasDirectInputChild(target)))
        ) {
          mutFlags.disclaimer = true;
        }
      } else if (n.nodeType === 3 && target && target.nodeType === 1 && !mutFlags.disclaimer) {
        if (isUnattachedInputGrandchild(target)) mutFlags.disclaimer = true;
      }
    }
  }

  function flushMutationBatches() {
    if (navBatch.length > 0) {
      try {
        const topNavs = navBatchUniform ? navBatch : topLevelNodes(navBatch);
        for (let i = 0; i < topNavs.length; i++) {
          const x = topNavs[i];
          if (!isHidden(x)) walkNav(x);
        }
      } finally {
        navBatch.length = 0;
        navBatchSet.clear();
        navBatchParent = null;
        navBatchUniform = true;
      }
    }
    if (headerBatch.length > 0) {
      try {
        for (let i = 0; i < headerBatch.length; i++) cleanHeader(headerBatch[i]);
      } finally {
        headerBatch.length = 0;
        headerBatchSet.clear();
      }
    }
    if (mutFlags.overlay) cleanSettingsMenus();
    if (mutFlags.disclaimer) cleanDisclaimer(false);
  }

  let observerStarted = false;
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
          const m = mutations[i];
          const type = m.type || "childList";
          if (type === "childList" && m.removedNodes && m.removedNodes.length > 0) sawRemoval = true;
          let target;
          if (type === "characterData") {
            target = m.target && m.target.parentElement;
            if (!target || target.nodeType !== 1) continue;
          } else {
            target = m.target;
          }

          let zone, matched;
          if (target === lastTarget) {
            zone = lastZone;
            matched = lastMatched;
          } else if (target && target.nodeType === 1) {
            zone = classifyTarget(target, useCache);
            matched = zoneMatchedEl;
            lastTarget = target;
            lastZone = zone;
            lastMatched = matched;
          } else {
            zone = ZONE_OTHER;
            matched = null;
          }
          if (zone === ZONE_SKIP) continue;

          let added = null;
          if (type === "childList") {
            added = m.addedNodes;
            if (!added || added.length === 0) continue;
          } else if (!target || target.nodeType !== 1) {
            continue;
          }

          if (zone === ZONE_OVERLAY) {
            if (type === "childList" && !hasRelevant(added, isOverlayNoise)) continue;
            if (matched) observeTextRoot(matched);
            mutFlags.overlay = true;
            continue;
          }
          if (zone === ZONE_HEADER && type === "childList" && !hasRelevant(added, isRippleOrDecor)) continue;

          domDirty = true;
          if (zone === ZONE_HEADER) {
            const hdrTarget = matched || target;
            observeTextRoot(hdrTarget);
            pushHeader(hdrTarget);
            continue;
          }
          if (zone === ZONE_DISCLAIMER) {
            if (matched && isDisclaimerNode(matched)) hideEl(matched);
            mutFlags.disclaimer = true;
            continue;
          }
          if (type !== "childList") {
            if (zone === ZONE_NAV) {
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
            continue;
          }
          if (zone === ZONE_NAV) handleNavAddedNodes(added, target);
          else handleOtherAddedNodes(added, target);
        }
        if (sawRemoval) pruneDisconnectedRefs();
        flushMutationBatches();
      } finally {
        if (useCache) { zoneCache.clear(); matchedCache.clear(); }
      }
    };

    const obs = new MutationObserver(onMutations);
    state.mainObs = obs;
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
