(function () {
  "use strict";
  const GL = globalThis.__glClean;
  if (!GL) return;
  delete globalThis.__glClean;

  const {
    docEl,
    now,
    isRawUi,
    state,
    hiddenEls,
    navSigCache,
    SIDENAV_OBS_TAGS,
    NAV_ROOT_TAGS,
    HEADER_TAGS,
    SKIP_SUBTREE_TAGS,
    INPUT_TAGS,
    NAV_ROOT_SEL,
    HEADER_SEL,
    MENU_PANEL_SEL,
    DISCLAIMER_OR_INPUT_SEL,
    GOOGLE_APPS_RE,
    GOOGLE_ACCOUNT_RE,
    isHidden,
    hideEl,
    isIconClass,
    isNavRoot,
    isHeaderEl,
    isNavItem,
    isMenuPanel,
    isChatScroller,
    isSkipNode,
    isRippleOrDecor,
    isOverlayNoise,
    isDisclaimerNode,
    isLocationNode,
    findGoogleAppsHost,
    observeTextRoot,
    topLevelNodes,
    findEnclosingNavHost,
    walkNav,
    cleanSettingsMenus,
    cleanDisclaimer,
    cleanHeader
  } = GL;

  // Sidebar transition freeze window (300ms native WAAPI animation + 40ms slack)
  const SIDENAV_TRANSITION_MS = 340;
  const SIDENAV_TOGGLE_TAGS = new Set(["CHAT-APP-SIDE-NAV-MENU-BUTTON", "SIDE-NAV-TOGGLE-BUTTON"]);
  const SIDENAV_TOGGLE_RE = /menu principal|main menu|barre latérale|sidebar|développer|réduire|collapse|expand/i;
  const ZONE_OTHER = 0, ZONE_SKIP = 1, ZONE_OVERLAY = 2, ZONE_NAV = 3, ZONE_HEADER = 4, ZONE_DISCLAIMER = 5;

  const observedSidenavs = new WeakSet();
  let sidenavAttrObs = null;
  let sidenavAnimatingUntil = 0;
  let sidenavFlushTimer = 0;
  let deferredNav = false;
  let deferredHeader = false;
  let deferredDisclaimer = false;
  let domDirty = false;

  // Reusable scratch collections (zero heap allocations per MutationObserver tick)
  const navBatch = [];
  const headerBatch = [];
  const zoneCache = new Map();
  const matchedCache = new Map();
  const walkPath = [];
  const mutFlags = { overlay: false, disclaimer: false, sidenavCheck: false };

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey && e.shiftKey && !e.altKey && (e.key === "U" || e.key === "u")) {
        e.preventDefault();
        const de = docEl();
        if (!de) return;
        const isRaw = de.classList.toggle("gl-raw-ui");
        try {
          localStorage.setItem("gl_raw_ui", isRaw ? "1" : "0");
        } catch (_) {}
        if (!isRaw) {
          sidenavAnimatingUntil = 0;
          fullPass();
        }
      }
    },
    true
  );

  function cleanAllNavs() {
    observeSidenavs();
    const roots = topLevelNodes(document.querySelectorAll(NAV_ROOT_SEL));
    for (let i = 0; i < roots.length; i++) {
      observeTextRoot(roots[i]);
      walkNav(roots[i]);
    }
  }

  // Deferred sidebar sweep (zero synchronous DOM work during 180 Hz sidebar transition)
  function flushAfterTransition() {
    sidenavFlushTimer = 0;
    if (isRawUi()) return;
    if (now() < sidenavAnimatingUntil) {
      armSidenavFlush();
      return;
    }
    const doNav = deferredNav;
    const doHeader = deferredHeader;
    const doDisclaimer = deferredDisclaimer;
    deferredNav = deferredHeader = deferredDisclaimer = false;
    if (doNav) cleanAllNavs();
    if (doHeader) cleanHeader();
    if (doDisclaimer) cleanDisclaimer(true);
  }

  function armSidenavFlush() {
    if (sidenavFlushTimer) clearTimeout(sidenavFlushTimer);
    const delay = Math.max(16, Math.ceil(sidenavAnimatingUntil - now()) + 16);
    sidenavFlushTimer = setTimeout(flushAfterTransition, delay);
  }

  function beginSidenavTransition(markNav) {
    sidenavAnimatingUntil = now() + SIDENAV_TRANSITION_MS;
    if (markNav) deferredNav = true;
    armSidenavFlush();
  }

  function isSidenavToggleTarget(el) {
    let cur = el;
    for (let d = 0; cur && cur.nodeType === 1 && d < 6; cur = cur.parentElement, d++) {
      const tag = cur.tagName;
      if (tag === "A" || tag === "MAIN" || SKIP_SUBTREE_TAGS.has(tag) || INPUT_TAGS.has(tag)) return false;
      if (SIDENAV_TOGGLE_TAGS.has(tag)) return true;
      const cl = cur.classList;
      if (
        cl &&
        cl.length > 0 &&
        (cl.contains("side-nav-menu-button") ||
          cl.contains("close-sidenav-button") ||
          cl.contains("close-sidenav-button-desktop") ||
          cl.contains("close-sidenav-button-mobile"))
      ) {
        return true;
      }
      if (tag === "BUTTON" || cur.getAttribute("role") === "button") {
        const tid = cur.getAttribute("data-test-id");
        if (tid) {
          const ltid = tid.toLowerCase();
          if (ltid.indexOf("side-nav-menu") !== -1 || ltid.indexOf("sidenav-menu") !== -1 || ltid === "main-menu-button") {
            return true;
          }
        }
        const aria = cur.getAttribute("aria-label");
        if (aria && SIDENAV_TOGGLE_RE.test(aria)) return true;
      }
    }
    return false;
  }

  window.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button === 0 && !isRawUi() && isSidenavToggleTarget(e.target)) beginSidenavTransition(true);
    },
    { capture: true, passive: true }
  );

  function observeSidenav(nav) {
    if (!nav || observedSidenavs.has(nav)) return;
    observedSidenavs.add(nav);
    if (!sidenavAttrObs) {
      sidenavAttrObs = new MutationObserver(() => {
        if (!isRawUi()) beginSidenavTransition(true);
      });
    }
    sidenavAttrObs.observe(nav, { attributes: true, attributeFilter: ["aria-expanded", "class"] });
  }

  function observeSidenavs(scope) {
    const root = scope && scope.nodeType === 1 ? scope : document;
    if (root !== document && SIDENAV_OBS_TAGS.has(root.tagName)) observeSidenav(root);
    if (root.querySelectorAll) {
      const found = root.querySelectorAll("bard-sidenav, side-navigation-v2, mat-sidenav");
      for (let i = 0; i < found.length; i++) observeSidenav(found[i]);
    }
  }

  function fullPass() {
    if (isRawUi()) return;
    domDirty = false;
    cleanAllNavs();
    cleanSettingsMenus();
    cleanDisclaimer(true);
    cleanHeader();
  }

  // Per-callback memoized zone classifier: each ancestor in a multi-mutation batch is classified at most once.
  let zoneMatchedEl = null;
  function classifyTarget(el, useCache) {
    if (useCache) {
      const hit = zoneCache.get(el);
      if (hit !== undefined) {
        zoneMatchedEl = matchedCache.get(el) || null;
        return hit;
      }
      walkPath.length = 0;
    }

    let zone = ZONE_OTHER;
    let matched = null;

    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (useCache) {
        const cached = zoneCache.get(cur);
        if (cached !== undefined) {
          zone = cached;
          matched = matchedCache.get(cur) || null;
          break;
        }
        walkPath.push(cur);
      }

      // Cheapest O(1) JS checks first (zero DOM attribute bindings)
      if (hiddenEls.has(cur)) { zone = ZONE_SKIP; break; }
      const tag = cur.tagName;
      if (SKIP_SUBTREE_TAGS.has(tag)) { zone = ZONE_SKIP; break; }
      if (cur === state.cachedOverlay) { zone = ZONE_OVERLAY; matched = cur; break; }
      if (NAV_ROOT_TAGS.has(tag)) { zone = ZONE_NAV; matched = cur; break; }
      if (cur === state.cachedHeader || HEADER_TAGS.has(tag)) {
        state.cachedHeader = cur;
        zone = ZONE_HEADER;
        matched = cur;
        break;
      }
      if (tag === "HALLUCINATION-DISCLAIMER") { zone = ZONE_DISCLAIMER; matched = cur; break; }
      if (tag === "INPUT-AREA-V2" || (state.cachedInputEl && cur === state.cachedInputEl && tag !== "INPUT-CONTAINER")) {
        zone = ZONE_OTHER;
        break;
      }
      if (cur === state.cachedInputParent || tag === "INPUT-GRADIENT" || tag === "INPUT-CONTAINER") {
        zone = ZONE_DISCLAIMER;
        matched = cur;
        break;
      }

      const cl = cur.classList;
      if (cl && cl.length > 0) {
        if (cl.contains("conversation-container") || cl.contains("conversations-container") || cl.contains("katex")) {
          zone = ZONE_SKIP;
          break;
        }
        if (cl.contains("cdk-overlay-container")) {
          state.cachedOverlay = cur;
          zone = ZONE_OVERLAY;
          matched = cur;
          break;
        }
        if (cl.contains("disclaimer-container") || cl.contains("bottom-disclaimer")) {
          zone = ZONE_DISCLAIMER;
          matched = cur;
          break;
        }
      }
      if (isChatScroller(cur, tag, cl)) { zone = ZONE_SKIP; break; }

      // Attribute checks (at most 1 read each for role / data-test-id / contenteditable)
      if (!cur.hasAttributes || cur.hasAttributes()) {
        if (cur.getAttribute("contenteditable") === "true") { zone = ZONE_SKIP; break; }
        const tid = cur.getAttribute("data-test-id");
        if (tid) {
          if (tid === "all-conversations" || tid === "conversation") { zone = ZONE_SKIP; break; }
          if (tid.toLowerCase().indexOf("disclaimer") !== -1) { zone = ZONE_DISCLAIMER; matched = cur; break; }
        }
        const role = cur.getAttribute("role");
        if (role === "navigation") { zone = ZONE_NAV; matched = cur; break; }
        if (role === "banner") { state.cachedHeader = cur; zone = ZONE_HEADER; matched = cur; break; }
      }
    }

    if (useCache) {
      for (let i = 0; i < walkPath.length; i++) {
        const node = walkPath[i];
        zoneCache.set(node, zone);
        if (matched) matchedCache.set(node, matched);
      }
      walkPath.length = 0;
    }
    zoneMatchedEl = matched;
    return zone;
  }

  function hasDirectInputChild(el) {
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (INPUT_TAGS.has(c.tagName)) return true;
    }
    return false;
  }

  const clearNavCacheUpTo = (fromEl, host) => {
    for (let cur = fromEl; cur && cur.nodeType === 1; cur = cur.parentElement) {
      navSigCache.delete(cur);
      if (cur === host) break;
    }
  };

  const hasNonRippleNode = (nodes) => {
    for (let j = 0; j < nodes.length; j++) {
      const an = nodes[j];
      if (an.nodeType !== 1 || !isRippleOrDecor(an)) return true;
    }
    return false;
  };

  const hasOverlayMenuCandidate = (nodes) => {
    for (let j = 0; j < nodes.length; j++) {
      const an = nodes[j];
      if (an.nodeType !== 1 || !isOverlayNoise(an)) return true;
    }
    return false;
  };

  const pushUnique = (arr, el) => {
    if (el && !isHidden(el) && arr.indexOf(el) === -1) arr.push(el);
  };

  const queueNavHost = (target, allowSelfFallback) => {
    const host =
      findEnclosingNavHost(target) ||
      (allowSelfFallback && (isNavItem(target) || isLocationNode(target)) ? target : null);
    if (host) {
      clearNavCacheUpTo(target, host);
      pushUnique(navBatch, host);
    }
  };

  const isUnattachedInputGrandchild = (target) => {
    if (state.cachedInputParent && state.cachedInputParent.isConnected) return false;
    const gp = target.parentElement && target.parentElement.parentElement;
    return !!(gp && hasDirectInputChild(gp));
  };

  function handleNavAddedNodes(added, target, matched) {
    if (matched) observeTextRoot(matched);
    for (let j = 0; j < added.length; j++) {
      const n = added[j];
      if (n.nodeType === 1) {
        if (isHidden(n) || isSkipNode(n) || isRippleOrDecor(n)) continue;
        if (n.childElementCount === 0) {
          if (isNavItem(n) || isLocationNode(n)) {
            pushUnique(navBatch, n);
          } else if (
            n.firstChild ||
            n.tagName === "MAT-ICON" ||
            n.tagName === "GEM-ICON" ||
            isIconClass(n.classList)
          ) {
            queueNavHost(target, false);
          }
        } else {
          if (SIDENAV_OBS_TAGS.has(n.tagName)) mutFlags.sidenavCheck = true;
          pushUnique(navBatch, n);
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
        if (n.classList && n.classList.contains("cdk-overlay-container")) {
          state.cachedOverlay = n;
          observeTextRoot(n);
          mutFlags.overlay = true;
          continue;
        }
        if (isMenuPanel(n)) { observeTextRoot(n); mutFlags.overlay = true; continue; }
        if (isNavRoot(n)) { mutFlags.sidenavCheck = true; observeTextRoot(n); pushUnique(navBatch, n); continue; }
        if (isHeaderEl(n)) { state.cachedHeader = n; observeTextRoot(n); pushUnique(headerBatch, n); continue; }
        if (isDisclaimerNode(n)) { hideEl(n); continue; }

        if (n.childElementCount === 0) {
          if (INPUT_TAGS.has(n.tagName)) mutFlags.disclaimer = true;
          continue;
        }

        if (!mutFlags.overlay && n.querySelector(MENU_PANEL_SEL)) mutFlags.overlay = true;

        const navs = topLevelNodes(n.querySelectorAll(NAV_ROOT_SEL));
        if (navs.length > 0) {
          mutFlags.sidenavCheck = true;
          for (let k = 0; k < navs.length; k++) {
            observeTextRoot(navs[k]);
            pushUnique(navBatch, navs[k]);
          }
        }

        const hdrs = topLevelNodes(n.querySelectorAll(HEADER_SEL));
        for (let k = 0; k < hdrs.length; k++) {
          observeTextRoot(hdrs[k]);
          pushUnique(headerBatch, hdrs[k]);
        }

        if (
          !mutFlags.disclaimer &&
          (INPUT_TAGS.has(n.tagName) ||
            n.querySelector(DISCLAIMER_OR_INPUT_SEL) ||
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
        const topNavs = topLevelNodes(navBatch);
        for (let i = 0; i < topNavs.length; i++) {
          const x = topNavs[i];
          if (isHidden(x)) continue;
          if (mutFlags.sidenavCheck) observeSidenavs(x);
          walkNav(x);
        }
      } finally {
        navBatch.length = 0;
      }
    }
    if (headerBatch.length > 0) {
      try {
        for (let i = 0; i < headerBatch.length; i++) cleanHeader(headerBatch[i]);
      } finally {
        headerBatch.length = 0;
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
      const deferDom = sidenavAnimatingUntil > 0 && now() < sidenavAnimatingUntil;
      mutFlags.overlay = false;
      mutFlags.disclaimer = false;
      mutFlags.sidenavCheck = false;

      const useCache = mutations.length > 1;
      try {
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          const type = m.type || "childList";
          let target;
          let added = null;

          if (type === "childList") {
            added = m.addedNodes;
            if (!added || added.length === 0) continue;
            target = m.target;
          } else if (type === "characterData") {
            target = m.target && m.target.parentElement;
            if (!target || target.nodeType !== 1) continue;
          } else if (type === "attributes") {
            target = m.target;
            if (!target || target.nodeType !== 1) continue;
          } else {
            continue;
          }

          let zone = ZONE_OTHER, matched = null;
          if (target && target.nodeType === 1) {
            zone = classifyTarget(target, useCache);
            matched = zoneMatchedEl;
          }

          if (zone === ZONE_SKIP) continue;
          if (zone === ZONE_OVERLAY) {
            if (type === "childList" && !hasOverlayMenuCandidate(added)) continue;
            if (matched) observeTextRoot(matched);
            mutFlags.overlay = true;
            continue;
          }

          if (zone === ZONE_HEADER && type === "childList" && !hasNonRippleNode(added)) continue;

          domDirty = true;
          if (deferDom) {
            if (zone === ZONE_NAV) deferredNav = true;
            else if (zone === ZONE_HEADER) deferredHeader = true;
            else if (zone === ZONE_DISCLAIMER) deferredDisclaimer = true;
            else { deferredNav = deferredHeader = deferredDisclaimer = true; }
            continue;
          }

          if (zone === ZONE_HEADER) {
            const hdrTarget = matched || target;
            observeTextRoot(hdrTarget);
            pushUnique(headerBatch, hdrTarget);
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
              if (isDisclaimerNode(target)) {
                hideEl(target);
                mutFlags.disclaimer = true;
              } else if (INPUT_TAGS.has(target.tagName)) {
                mutFlags.disclaimer = true;
              } else if (m.attributeName === "aria-label") {
                const aria = target.getAttribute("aria-label") || "";
                if (aria && GOOGLE_APPS_RE.test(aria) && !GOOGLE_ACCOUNT_RE.test(aria)) {
                  hideEl(findGoogleAppsHost(target));
                }
              }
            } else if (!mutFlags.disclaimer && isUnattachedInputGrandchild(target)) {
              mutFlags.disclaimer = true;
            }
            continue;
          }

          if (zone === ZONE_NAV) {
            handleNavAddedNodes(added, target, matched);
          } else {
            handleOtherAddedNodes(added, target);
          }
        }

        flushMutationBatches();
      } finally {
        if (useCache) {
          zoneCache.clear();
          matchedCache.clear();
        }
      }
    };

    const obs = new MutationObserver(onMutations);

    // Global observer intentionally omits characterData so LLM token streaming and
    // prompt typing inside <rich-textarea> never emit text MutationRecords to this script.
    // Scoped characterData observation is attached only to nav, header, overlay & disclaimer siblings.
    state.scopedTextObs = new MutationObserver(onMutations);
    obs.observe(de, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "href",
        "routerlink",
        "ng-reflect-router-link",
        "aria-label",
        "data-test-id",
        "fonticon",
        "data-mat-icon-name",
        "svgicon",
        "icon",
        "mattooltip",
        "title"
      ]
    });
  }

  function scheduleIdlePass() {
    const run = () => {
      if (isRawUi()) return;
      if (sidenavAnimatingUntil > 0 && now() < sidenavAnimatingUntil) {
        deferredNav = deferredHeader = deferredDisclaimer = true;
        armSidenavFlush();
        return;
      }
      if (
        !domDirty &&
        state.cachedHeader &&
        state.cachedHeader.isConnected &&
        state.cachedInputParent &&
        state.cachedInputParent.isConnected
      ) {
        return;
      }
      fullPass();
    };
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(run, { timeout: 1500 });
    } else {
      setTimeout(run, 600);
    }
  }

  startObserver();
  const boot = () => {
    startObserver();
    fullPass();
    scheduleIdlePass();
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
