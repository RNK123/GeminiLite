(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  let cachedDocEl = document.documentElement;
  const docEl = () => cachedDocEl || (cachedDocEl = document.documentElement);
  const now =
    typeof performance === "object" && performance && typeof performance.now === "function"
      ? () => performance.now()
      : () => Date.now();
  const isRawUi = () => {
    const de = docEl();
    return !!(de && de.classList.contains("gl-raw-ui"));
  };

  try {
    if (localStorage.getItem("gl_raw_ui") === "1" && docEl()) {
      docEl().classList.add("gl-raw-ui");
    }
  } catch (_) {}

  // Shared mutable DOM/observer references across clean-* modules
  const state = {
    cachedOverlay: null,
    cachedHeader: null,
    cachedInputEl: null,
    cachedInputParent: null,
    scopedTextObs: null
  };

  // Shared per-element WeakSet/WeakMap caches (zero memory leaks when Angular recycles views)
  const hiddenEls = new WeakSet();
  const navSigCache = new WeakMap();
  const observedTextRoots = new WeakSet();

  // Reusable scratch stack for non-reentrant iterative descendant walks
  const descStack = [];

  // O(1) tag sets replacing hot matches()/closest() selector strings
  const SIDENAV_OBS_TAGS = new Set(["BARD-SIDENAV", "SIDE-NAVIGATION-V2", "MAT-SIDENAV"]);
  const NAV_ROOT_TAGS = new Set([...SIDENAV_OBS_TAGS, "NAV"]);
  const HEADER_TAGS = new Set(["HEADER", "TOP-BAR-ACTIONS"]);
  const ALWAYS_HIDE_NAV_TAGS = new Set([
    "MY-STUFF-SIDE-NAV-ENTRY-BUTTON",
    "BOT-LIST-SIDE-NAV-ENTRY-BUTTON",
    "GEMS-LIST-SIDE-NAV-ENTRY",
    "SIDE-NAV-ACTIVITY-BUTTON",
    "G1-DYNAMIC-UPSELL-BUTTON",
    "M10N-BUTTON",
    "REFERRAL-BUTTON"
  ]);
  const SHARED_NAV_TAGS = [
    ...ALWAYS_HIDE_NAV_TAGS,
    "GEM-NAV-LIST-ITEM",
    "SIDE-NAV-ACTION-BUTTON",
    "SIDE-NAV-ENTRY-BUTTON"
  ];
  const NAV_ROW_TAGS = new Set([...SHARED_NAV_TAGS, "MAT-LIST-ITEM", "LI"]);
  const NAV_ITEM_TAGS = new Set([...SHARED_NAV_TAGS, "A", "BUTTON", "GEM-ICON-BUTTON"]);
  const SKIP_SUBTREE_TAGS = new Set([
    "CONVERSATIONS-LIST", "MESSAGE-CONTENT", "MODEL-RESPONSE", "USER-QUERY",
    "RESPONSE-CONTAINER", "MARKDOWN", "CODE-BLOCK", "XAP-CODE-EDITOR", "PRE",
    "RICH-TEXTAREA", "MODEL-THOUGHTS", "THINKING-CARD", "STRUCTURED-CONTENT-CONTAINER",
    "USER-QUERY-CONTENT", "RESPONSE-ELEMENT", "MESSAGE-ACTIONS", "TABLE-BLOCK",
    "MATH", "CANVAS", "AUDIO", "VIDEO",
    "HEAD", "NOSCRIPT", "TEMPLATE", "TITLE", "BASE",
    "SCRIPT", "STYLE", "SVG", "LINK", "META"
  ]);
  const INPUT_TAGS = new Set(["INPUT-AREA-V2", "INPUT-CONTAINER"]);
  const LOCATION_TAGS = new Set(["LOCATION-FOOTER", "SIDE-NAV-LOCATION-FOOTER"]);

  // Cold-path selectors (fullPass, root mounts, overlay menus)
  const NAV_ROOT_SEL = 'bard-sidenav, side-navigation-v2, mat-sidenav, nav, [role="navigation"]';
  const HEADER_SEL = 'header, top-bar-actions, [role="banner"]';
  const MENU_PANEL_SEL = '[role="menu"], .mat-mdc-menu-panel, gem-menu';
  const DISCLAIMER_SEL =
    'hallucination-disclaimer, .disclaimer-container, .bottom-disclaimer, [data-test-id*="disclaimer"]';
  const DISCLAIMER_OR_INPUT_SEL = DISCLAIMER_SEL + ", input-area-v2, input-container";

  const GOOGLE_APPS_RE = /applications google|google apps/i;
  const GOOGLE_ACCOUNT_RE = /compte google|google account/i;
  const ACCOUNT_GUARD_SEL = 'img, [href*="accounts.google.com"], iframe[src*="/widget/account"]';
  const ACCOUNT_WIDGET_SEL =
    '[href*="accounts.google.com"], iframe[src*="/widget/account"], img[src*="googleusercontent.com"], a[aria-label*="Compte Google" i], button[aria-label*="Compte Google" i], a[aria-label*="Google Account" i], button[aria-label*="Google Account" i]';

  // O(1) element predicates (zero CSS selector engine, zero layout reads)
  const isHidden = (el) => hiddenEls.has(el);
  const hideEl = (el) => {
    if (!el || hiddenEls.has(el)) return;
    hiddenEls.add(el);
    if (el.getAttribute("data-gl-hidden") !== "1") el.setAttribute("data-gl-hidden", "1");
  };
  const hasClass = (el, cls) => !!(el.classList && el.classList.contains(cls));
  const isIconClass = (cl) =>
    !!(
      cl &&
      cl.length > 0 &&
      (cl.contains("mat-icon") ||
        cl.contains("google-symbols") ||
        cl.contains("material-icons") ||
        cl.contains("material-symbols-outlined"))
    );
  const isNavRoot = (el) => NAV_ROOT_TAGS.has(el.tagName) || el.getAttribute("role") === "navigation";
  const isHeaderEl = (el) => HEADER_TAGS.has(el.tagName) || el.getAttribute("role") === "banner";
  const isNavItem = (el) =>
    NAV_ITEM_TAGS.has(el.tagName) || el.getAttribute("role") === "button" || hasClass(el, "mat-mdc-list-item");
  const isNavRow = (el) => NAV_ROW_TAGS.has(el.tagName) || hasClass(el, "side-nav-entry-container");
  const isMenuPanel = (el) =>
    el.tagName === "GEM-MENU" || el.getAttribute("role") === "menu" || hasClass(el, "mat-mdc-menu-panel");
  const isSubmenuBoundary = (el) =>
    isMenuPanel(el) || hasClass(el, "submenu-container") || hasClass(el, "mobile-submenu-container");

  function isChatScroller(el, tag, cl) {
    if (tag !== "INFINITE-SCROLLER") return false;
    if (el.id === "chat-history" || (cl && cl.contains("chat-history"))) return true;
    const p = el.parentElement;
    return !!(p && p.tagName === "CHAT-WINDOW-CONTENT");
  }

  function isSkipNode(el) {
    const tag = el.tagName;
    if (SKIP_SUBTREE_TAGS.has(tag)) return true;
    const cl = el.classList;
    if (
      cl &&
      cl.length > 0 &&
      (cl.contains("conversation-container") || cl.contains("conversations-container") || cl.contains("katex"))
    ) {
      return true;
    }
    if (isChatScroller(el, tag, cl)) return true;
    if (el.getAttribute("contenteditable") === "true") return true;
    const tid = el.getAttribute("data-test-id");
    return tid === "all-conversations" || tid === "conversation";
  }

  function isRippleOrDecor(el) {
    const cl = el.classList;
    return !!(
      cl &&
      cl.length > 0 &&
      (cl.contains("mat-ripple-element") ||
        cl.contains("mat-mdc-button-ripple") ||
        cl.contains("mat-mdc-button-persistent-ripple") ||
        cl.contains("mdc-button__ripple") ||
        cl.contains("mdc-icon-button__ripple") ||
        cl.contains("mat-mdc-focus-indicator") ||
        cl.contains("mat-mdc-button-touch-target"))
    );
  }

  function isOverlayNoise(el) {
    const tag = el.tagName;
    if (tag === "MAT-TOOLTIP-COMPONENT") return true;
    if (isRippleOrDecor(el)) return true;
    const cl = el.classList;
    if (cl && cl.length > 0) {
      if (cl.contains("cdk-overlay-backdrop") || cl.contains("mat-mdc-tooltip") || cl.contains("cdk-visually-hidden")) {
        return true;
      }
      if (cl.contains("cdk-overlay-pane")) {
        const fc = el.firstElementChild;
        if (fc && !fc.nextElementSibling && fc.tagName === "MAT-TOOLTIP-COMPONENT") return true;
      }
    }
    return false;
  }

  // Structural lookup for OneGoogle's 9-dots Apps wrapper (never relies on obfuscated Closure classes).
  function findGoogleAppsHost(btn) {
    if (!btn || btn.nodeType !== 1) return btn;
    if (btn.closest) {
      const gbwa = btn.closest("#gbwa");
      if (gbwa && (!gbwa.querySelector || !gbwa.querySelector(ACCOUNT_GUARD_SEL))) return gbwa;
    }
    let candidate = btn;
    for (let d = 0; d < 6; d++) {
      const p = candidate.parentElement;
      if (!p || p.nodeType !== 1) return btn;
      if (p.querySelector && p.querySelector(ACCOUNT_WIDGET_SEL)) {
        if (candidate !== btn && candidate.querySelector && candidate.querySelector(ACCOUNT_GUARD_SEL)) {
          return btn;
        }
        return candidate;
      }
      if (p.tagName !== "DIV" || isHeaderEl(p)) return btn;
      candidate = p;
    }
    return btn;
  }

  function observeTextRoot(el) {
    const obs = state.scopedTextObs;
    if (!obs || !el || el.nodeType !== 1 || observedTextRoots.has(el)) return;
    observedTextRoots.add(el);
    try {
      obs.observe(el, { characterData: true, subtree: true });
    } catch (_) {}
  }

  function isDisclaimerNode(el) {
    if (el.tagName === "HALLUCINATION-DISCLAIMER") return true;
    const cl = el.classList;
    if (cl && cl.length > 0 && (cl.contains("disclaimer-container") || cl.contains("bottom-disclaimer"))) return true;
    const tid = el.getAttribute("data-test-id");
    return !!(tid && tid.toLowerCase().indexOf("disclaimer") !== -1);
  }

  function isLocationNode(el) {
    if (LOCATION_TAGS.has(el.tagName) || hasClass(el, "location-footer")) return true;
    const tid = el.getAttribute("data-test-id");
    return !!(tid && tid.toLowerCase().indexOf("location") !== -1);
  }

  // Bounded text utilities (avoid el.textContent allocations on large subtrees)
  function hashText(h, v) {
    const n = v.length;
    h = ((h << 5) - h + n) | 0;
    if (n <= 64) {
      for (let i = 0; i < n; i++) h = ((h << 5) - h + v.charCodeAt(i)) | 0;
      return h;
    }
    h = ((h << 5) - h + v.charCodeAt(0)) | 0;
    h = ((h << 5) - h + v.charCodeAt(n >> 2)) | 0;
    h = ((h << 5) - h + v.charCodeAt(n >> 1)) | 0;
    h = ((h << 5) - h + v.charCodeAt((n * 3) >> 2)) | 0;
    return ((h << 5) - h + v.charCodeAt(n - 1)) | 0;
  }

  function fastTextSig(el) {
    const first = el.firstChild;
    if (!first) return "0:0";
    if (first.nodeType === 3 && !first.nextSibling) {
      const v = first.nodeValue;
      return v.length ? v.length + ":" + hashText(0, v) : "0:0";
    }
    let h = 0, len = 0, nodes = 0;
    (function walk(node) {
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) {
          const v = c.nodeValue;
          if (v.length > 0) {
            len += v.length;
            h = hashText(h, v);
          }
        } else if (c.nodeType === 1 && ++nodes <= 48) {
          walk(c);
        }
      }
    })(el);
    return len + ":" + h;
  }

  function getShortText(el, maxLen) {
    let out = "", nodes = 0;
    function walk(node) {
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) {
          if (c.nodeValue) {
            out += c.nodeValue;
            if (out.length > maxLen) return false;
          }
        } else if (c.nodeType === 1) {
          if (++nodes > 64 || !walk(c)) return false;
        }
      }
      return true;
    }
    return walk(el) ? out.trim() : null;
  }

  function getCleanLabel(el) {
    let out = "";
    (function walk(node) {
      if (node.nodeType === 3) {
        out += node.nodeValue;
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === "MAT-ICON" || tag === "GEM-ICON" || tag === "SVG" || tag === "STYLE" || tag === "SCRIPT") return;
      if (node !== el && isSubmenuBoundary(node)) return;
      if (node.getAttribute("aria-hidden") === "true" || isIconClass(node.classList)) return;
      for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
    })(el);
    return out.replace(/\s+/g, " ").trim().toLowerCase();
  }

  function topLevelNodes(list) {
    const len = list.length;
    if (len <= 1) return len === 1 ? [list[0]] : [];
    const out = [];
    if (len <= 4) {
      for (let i = 0; i < len; i++) {
        const el = list[i];
        let nested = false;
        for (let j = 0; j < len; j++) {
          if (i !== j && list[j].contains(el)) {
            nested = true;
            break;
          }
        }
        if (!nested) out.push(el);
      }
      return out;
    }
    const set = new Set();
    for (let i = 0; i < len; i++) set.add(list[i]);
    for (let i = 0; i < len; i++) {
      const el = list[i];
      let nested = false;
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (set.has(p)) {
          nested = true;
          break;
        }
      }
      if (!nested) out.push(el);
    }
    return out;
  }

  // Non-reentrant iterative descendant walk using module scratch stack (zero array allocs)
  function walkDescendants(root, limit, fn) {
    descStack.length = 0;
    let nodes = 0;
    for (let c = root.lastElementChild; c; c = c.previousElementSibling) descStack.push(c);
    try {
      while (descStack.length > 0 && ++nodes <= limit) {
        const cur = descStack.pop();
        if (fn(cur)) return true;
        for (let c = cur.lastElementChild; c; c = c.previousElementSibling) descStack.push(c);
      }
      return false;
    } finally {
      descStack.length = 0;
    }
  }

  // Ephemeral isolated-world bridge (deleted immediately by clean.js once wired)
  Object.defineProperty(globalThis, "__glClean", {
    configurable: true,
    enumerable: false,
    writable: false,
    value: {
      docEl,
      now,
      isRawUi,
      state,
      hiddenEls,
      navSigCache,
      SIDENAV_OBS_TAGS,
      NAV_ROOT_TAGS,
      HEADER_TAGS,
      ALWAYS_HIDE_NAV_TAGS,
      SKIP_SUBTREE_TAGS,
      INPUT_TAGS,
      NAV_ROOT_SEL,
      HEADER_SEL,
      MENU_PANEL_SEL,
      DISCLAIMER_SEL,
      DISCLAIMER_OR_INPUT_SEL,
      GOOGLE_APPS_RE,
      GOOGLE_ACCOUNT_RE,
      isHidden,
      hideEl,
      hasClass,
      isIconClass,
      isNavRoot,
      isHeaderEl,
      isNavItem,
      isNavRow,
      isMenuPanel,
      isSubmenuBoundary,
      isChatScroller,
      isSkipNode,
      isRippleOrDecor,
      isOverlayNoise,
      isDisclaimerNode,
      isLocationNode,
      findGoogleAppsHost,
      observeTextRoot,
      fastTextSig,
      getShortText,
      getCleanLabel,
      topLevelNodes,
      walkDescendants
    }
  });
})();
