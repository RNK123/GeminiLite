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

  // Per-element caches (WeakMap/WeakSet: zero memory leaks when Angular recycles views)
  const hiddenEls = new WeakSet();
  const headerSigCache = new WeakMap();
  const navSigCache = new WeakMap();
  const disclaimerSigCache = new WeakMap();
  const menuSigCache = new WeakMap();
  const observedSidenavs = new WeakSet();
  const observedTextRoots = new WeakSet();
  let scopedTextObs = null;
  let sidenavAttrObs = null;

  let cachedOverlay = null;
  let cachedHeader = null;
  let cachedInputEl = null;
  let cachedInputParent = null;

  // Sidebar transition freeze window (300ms native WAAPI animation + 40ms slack)
  const SIDENAV_TRANSITION_MS = 340;
  let sidenavAnimatingUntil = 0;
  let sidenavFlushTimer = 0;
  let deferredNav = false;
  let deferredHeader = false;
  let deferredDisclaimer = false;
  let domDirty = false;

  // Reusable scratch collections (zero heap allocations per MutationObserver tick)
  const navBatch = [];
  const headerBatch = [];
  const descStack = [];
  const zoneCache = new Map();
  const matchedCache = new Map();
  const walkPath = [];
  const mutFlags = { overlay: false, disclaimer: false, sidenavCheck: false };

  // O(1) tag sets replacing hot matches()/closest() selector strings
  const SIDENAV_OBS_TAGS = new Set(["BARD-SIDENAV", "SIDE-NAVIGATION-V2", "MAT-SIDENAV"]);
  const NAV_ROOT_TAGS = new Set([...SIDENAV_OBS_TAGS, "NAV"]);
  const HEADER_TAGS = new Set(["HEADER", "TOP-BAR-ACTIONS"]);
  const UPSELL_TAGS = new Set(["UPSELL-BUTTON", "G1-DYNAMIC-UPSELL-BUTTON", "M10N-BUTTON", "REFERRAL-BUTTON"]);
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
  const PROTECT_TESTIDS = new Set([
    "side-nav-sparkle-button",
    "project-item-button-gem",
    "personal-context-button",
    "mobile-personal-context-button",
    "projects-side-nav-entry-button",
    "desktop-usage-metrics-button",
    "mobile-usage-metrics-button",
    "desktop-theme-menu-button",
    "desktop-manage-subscription-button",
    "mobile-manage-subscription-button"
  ]);
  const SIDENAV_TOGGLE_TAGS = new Set(["CHAT-APP-SIDE-NAV-MENU-BUTTON", "SIDE-NAV-TOGGLE-BUTTON"]);
  const INPUT_TAGS = new Set(["INPUT-AREA-V2", "INPUT-CONTAINER"]);
  const LOCATION_TAGS = new Set(["LOCATION-FOOTER", "SIDE-NAV-LOCATION-FOOTER"]);

  // Cold-path selectors (fullPass, root mounts, overlay menus)
  const NAV_ROOT_SEL = 'bard-sidenav, side-navigation-v2, mat-sidenav, nav, [role="navigation"]';
  const HEADER_SEL = 'header, top-bar-actions, [role="banner"]';
  const MENU_PANEL_SEL = '[role="menu"], .mat-mdc-menu-panel, gem-menu';
  const MENU_ITEM_SEL = '[role="menuitem"], .mat-mdc-menu-item, a[mat-menu-item], button[mat-menu-item], gem-menu-item';
  const DISCLAIMER_SEL =
    'hallucination-disclaimer, .disclaimer-container, .bottom-disclaimer, [data-test-id*="disclaimer"]';
  const DISCLAIMER_OR_INPUT_SEL = DISCLAIMER_SEL + ", input-area-v2, input-container";

  const HIDE_LABELS = new Set([
    "étudiants", "students", "images", "vidéos", "videos",
    "bibliothèque", "library", "mes contenus", "my stuff", "labs",
    "personnaliser", "personalize", "customize", "gems",
    "activité", "activity", "activité dans les applications gemini", "gemini apps activity",
    "code", "coder", "aide", "help",
    "envoyer des commentaires", "send feedback",
    "mises à jour", "updates", "pour les entreprises", "for business"
  ]);

  const PROTECT_ICONS = new Set([
    "menu", "menu_open", "side_nav", "side_nav_collapse", "side_nav_expand",
    "edit_square", "edit_rectangle", "note_add", "add", "search",
    "settings", "settings_applications", "chat_bubble", "forum",
    "keyboard_arrow_down", "keyboard_arrow_up", "expand_more", "expand_less",
    "more_vert", "push_pin", "delete", "edit", "share", "close", "arrow_back"
  ]);

  const HIDE_ICONS = new Set([
    "history", "manage_history", "grid_view", "widgets", "apps", "dashboard",
    "collections_bookmark", "perm_media", "photo_library", "image_create", "school",
    "science", "experiment", "biotech", "google_labs", "movie", "video_library", "smart_display",
    "hexagon", "diamond", "gems", "tune", "palette", "auto_awesome_mosaic",
    "extension", "campaign", "enterprise"
  ]);

  const HIDE_NON_SETTINGS_MENU_LABELS = new Set([
    "activité",
    "activité dans les applications gemini",
    "gemini apps activity"
  ]);

  const CONV_HREF_RE = /\/(app|notebook|project|gem)\/[a-zA-Z0-9_-]{4,}/;
  const HEADER_UPSELL_RE =
    /^(?:passer à |essayer gemini|mettre à niveau|upgrade to |try gemini|upgrade$)/;
  const SETTINGS_SIGNATURE_RE =
    /^(contexte personnel|personal context|limites d['’]utilisation|usage limits|gérer l['’]abonnement|manage subscription|afficher les abonnements|view subscriptions|importer la mémoire|import memory|actions programmées|scheduled actions|vos liens publics|your public links|gemini notebook|filigrane multimédia|media watermark|raccourcis clavier|keyboard shortcuts)/i;
  const SETTINGS_KEEP_RE =
    /^(thème|theme|contexte personnel|personal context|gérer l['’]abonnement|manage subscription|limites d['’]utilisation|usage limits)(?=$|[^\p{L}\p{N}_])/iu;
  const PROTECT_LABEL_RE =
    /paramètres|settings|nouvelle|new chat|rechercher|search|menu principal|main menu|barre latérale|sidebar|développer|réduire|collapse|expand|temporaire|temporary|gérer l['’]abonnement|manage subscription/i;
  const HIDE_META_RE =
    /(?:^|[^\p{L}\p{N}_])(étudiants|students|bibliothèque|library|mes contenus|my stuff|labs|personnaliser|personalize|customize|gems|activité|activity|vidéos|videos|images|envoyer des commentaires|send feedback|pour les entreprises|for business)(?=$|[^\p{L}\p{N}_])/iu;
  const HIDE_TESTID_RE =
    /activity|my-stuff|mystuff|library|student|labs|personalize|customize|gems|bot-list|upsell|upgrade|promo|media-library|explore-gems|images-side-nav|videos-side-nav|learn-side-nav|your-day-side-nav|agent-all-tasks-side-nav|agent-schedules-side-nav|try-bard-advanced-button|personal-intelligence-button|help-and-support|send-feedback|gemini-enterprise|gemini-developer|side-nav-sparkle-badge|import-hub-settings|notebook-lm/i;
  const HIDE_HREF_RE =
    /\/(mystuff|library|students|labs|images|videos|personalize|gems|code|customize|business|learning)(\/|$|\?)/i;
  const LOCATION_BTN_RE = /mettre à jour la position|update location/i;
  const LOCATION_STOP_RE = /paramètres|settings|nouvelle|new chat/i;
  const DISCLAIMER_TEXT_RE =
    /gemini est une ia et peut se tromper|votre confidentialité et gemini|gemini can make mistakes|gemini may display inaccurate|your privacy\s*(&|and)\s*gemini/i;
  const GOOGLE_APPS_RE = /applications google|google apps/i;
  const GOOGLE_ACCOUNT_RE = /compte google|google account/i;
  const SIDENAV_TOGGLE_RE = /menu principal|main menu|barre latérale|sidebar|développer|réduire|collapse|expand/i;
  const ACCOUNT_GUARD_SEL = 'img, [href*="accounts.google.com"], iframe[src*="/widget/account"]';
  const ACCOUNT_WIDGET_SEL =
    '[href*="accounts.google.com"], iframe[src*="/widget/account"], img[src*="googleusercontent.com"], a[aria-label*="Compte Google" i], button[aria-label*="Compte Google" i], a[aria-label*="Google Account" i], button[aria-label*="Google Account" i]';

  const ICON_NONE = 0, ICON_HIDE = 1, ICON_PROTECT = 2;
  const ZONE_OTHER = 0, ZONE_SKIP = 1, ZONE_OVERLAY = 2, ZONE_NAV = 3, ZONE_HEADER = 4, ZONE_DISCLAIMER = 5;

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
    if (!scopedTextObs || !el || el.nodeType !== 1 || observedTextRoots.has(el)) return;
    observedTextRoots.add(el);
    try {
      scopedTextObs.observe(el, { characterData: true, subtree: true });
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

  // Navigation item inspection (zero querySelectorAll on hot path)
  function inspectRowIcons(row) {
    let state = ICON_NONE;
    walkDescendants(row, 64, (ic) => {
      const tag = ic.tagName;
      const fi =
        ic.getAttribute("fonticon") ||
        ic.getAttribute("data-mat-icon-name") ||
        ic.getAttribute("svgicon") ||
        ic.getAttribute("icon");
      if (tag !== "GEM-ICON" && tag !== "MAT-ICON" && !fi && !isIconClass(ic.classList)) return false;
      const attrName = fi || ic.getAttribute("name");
      if (attrName) {
        const norm = attrName.trim().toLowerCase();
        if (PROTECT_ICONS.has(norm)) { state = ICON_PROTECT; return true; }
        if (HIDE_ICONS.has(norm)) state = ICON_HIDE;
      }
      const txt = getShortText(ic, 40);
      if (txt) {
        const normTxt = txt.toLowerCase();
        if (PROTECT_ICONS.has(normTxt)) { state = ICON_PROTECT; return true; }
        if (HIDE_ICONS.has(normTxt)) state = ICON_HIDE;
      }
      return false;
    });
    return state;
  }

  function appendMetaAttrs(t, parts) {
    let found = false;
    const a = t.getAttribute("aria-label");
    const m = t.getAttribute("mattooltip");
    const ti = t.getAttribute("title");
    if (a) { parts.push(a); found = true; }
    if (m) { parts.push(m); found = true; }
    if (ti) { parts.push(ti); found = true; }
    return found;
  }

  function getAttrMeta(el, row, elAria, elTip, elTitle) {
    const parts = [];
    if (elAria) parts.push(elAria);
    if (elTip) parts.push(elTip);
    if (elTitle) parts.push(elTitle);
    if (row !== el) appendMetaAttrs(row, parts);
    walkDescendants(el, 48, (cur) => appendMetaAttrs(cur, parts));
    return parts.length > 0 ? parts.join(" ").trim().toLowerCase() : "";
  }

  const readHrefAttr = (t) =>
    t.getAttribute("href") || t.getAttribute("routerlink") || t.getAttribute("ng-reflect-router-link") || "";

  function getHref(el, row, elHref, ancestorHref) {
    let h = elHref || (row !== el ? readHrefAttr(row) : "");
    if (h) return h.toLowerCase();
    if (el.tagName !== "A") {
      walkDescendants(el, 48, (cur) => {
        if (cur.tagName !== "A") return false;
        h = readHrefAttr(cur);
        return !!h;
      });
      if (h) return h.toLowerCase();
    }
    return ancestorHref ? ancestorHref.toLowerCase() : "";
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

    if (ALWAYS_HIDE_NAV_TAGS.has(el.tagName) || ALWAYS_HIDE_NAV_TAGS.has(row.tagName)) {
      hideEl(row);
      return true;
    }

    const tid1 = el.getAttribute("data-test-id") || "";
    const tid2 = row !== el ? row.getAttribute("data-test-id") || "" : "";
    if ((tid1 && PROTECT_TESTIDS.has(tid1)) || (tid2 && PROTECT_TESTIDS.has(tid2))) {
      return false;
    }

    const elAria = el.getAttribute("aria-label") || "";
    const elTip = el.getAttribute("mattooltip") || "";
    const elTitle = el.getAttribute("title") || "";
    const elHref = readHrefAttr(el);
    const sig = elAria + "|" + elTip + "|" + elTitle + "|" + elHref + "|" + tid1 + "|" + tid2 + "|" + fastTextSig(el);
    if (navSigCache.get(el) === sig) return false;
    navSigCache.set(el, sig);

    const iconState = inspectRowIcons(row);
    if (iconState === ICON_PROTECT) return false;

    const label = getCleanLabel(el);
    const meta = getAttrMeta(el, row, elAria, elTip, elTitle);
    if (PROTECT_LABEL_RE.test(label + " " + meta)) return false;

    const href = getHref(el, row, elHref, foundAnchorHref);
    if (href && CONV_HREF_RE.test(href)) return false;

    const shouldHide =
      HIDE_LABELS.has(label) ||
      (meta && HIDE_META_RE.test(meta)) ||
      ((tid1 || tid2) && HIDE_TESTID_RE.test(tid1 + " " + tid2)) ||
      (href &&
        (HIDE_HREF_RE.test(href) ||
          href.indexOf("myactivity.google.com") !== -1 ||
          href.indexOf("labs.google") !== -1 ||
          href.indexOf("one.google.com/explore-plan") !== -1)) ||
      iconState === ICON_HIDE;

    if (shouldHide) {
      hideEl(row);
      return true;
    }
    return false;
  }

  function checkLocationEl(el) {
    if (isLocationNode(el)) {
      hideEl(el);
      return true;
    }
    if (el.tagName !== "A" && el.tagName !== "BUTTON") return false;
    const txt = getShortText(el, 80);
    if (!txt || !LOCATION_BTN_RE.test(txt)) return false;

    let box = null;
    for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (isLocationNode(cur) || cur.tagName === "FOOTER") {
        box = cur;
        break;
      }
      if (isNavRoot(cur)) break;
    }
    if (!box) {
      box = el;
      while (box.parentElement && box.parentElement.tagName === "DIV") {
        const p = box.parentElement;
        const pt = getShortText(p, 240);
        if (
          pt === null ||
          p.querySelector("conversations-list, side-nav-action-button") ||
          LOCATION_STOP_RE.test(pt)
        ) {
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
    const stack = [root];
    while (stack.length > 0) {
      const el = stack.pop();
      if (isHidden(el) || isSkipNode(el)) continue;
      if (checkLocationEl(el) || isHidden(el)) continue;
      if (isNavItem(el) && (processNavEl(el) || isHidden(el))) continue;
      for (let c = el.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
    }
  }

  // Settings menu strict whitelist (zero flicker, preserves nested submenus like Thème)
  function isOwnedByPanel(node, panel) {
    for (let cur = node.parentElement; cur && cur !== panel; cur = cur.parentElement) {
      if (isSubmenuBoundary(cur)) return false;
    }
    return true;
  }

  function findMenuItemHost(item, panel) {
    let fallback = item;
    for (let cur = item; cur && cur.nodeType === 1 && cur !== panel; cur = cur.parentElement) {
      if (cur !== item && isSubmenuBoundary(cur)) break;
      const tag = cur.tagName;
      if (tag === "LI" || tag === "GEM-MENU-ITEM" || tag === "KEYBOARD-SHORTCUTS-SETTINGS-MENU-ITEM") {
        return cur;
      }
      if (cur.getAttribute("role") === "menuitem" || hasClass(cur, "mat-mdc-menu-item")) {
        fallback = cur;
      }
    }
    return fallback;
  }

  function isProtectedMenuItem(item, host) {
    const t1 = item.getAttribute("data-test-id");
    if (t1 && PROTECT_TESTIDS.has(t1)) return true;
    const t2 = host !== item ? host.getAttribute("data-test-id") : null;
    return !!(t2 && PROTECT_TESTIDS.has(t2));
  }

  function cleanSettingsMenus() {
    if (isRawUi()) return;
    if (!cachedOverlay || !cachedOverlay.isConnected) {
      cachedOverlay = document.querySelector(".cdk-overlay-container");
    }
    if (cachedOverlay) observeTextRoot(cachedOverlay);
    const panels = cachedOverlay
      ? cachedOverlay.childElementCount === 0
        ? null
        : cachedOverlay.querySelectorAll(MENU_PANEL_SEL)
      : document.querySelectorAll(MENU_PANEL_SEL);
    if (!panels || panels.length === 0) return;

    for (let p = 0; p < panels.length; p++) {
      const panel = panels[p];
      const pSig = panel.childElementCount + "|" + fastTextSig(panel);
      if (menuSigCache.get(panel) === pSig) continue;

      const rawItems = panel.querySelectorAll(MENU_ITEM_SEL);
      if (rawItems.length === 0) continue;
      menuSigCache.set(panel, pSig);

      const entries = [];
      const hostMap = new Map();
      for (let i = 0; i < rawItems.length; i++) {
        const item = rawItems[i];
        if (!isOwnedByPanel(item, panel)) continue;
        const host = findMenuItemHost(item, panel);
        const isProt = isProtectedMenuItem(item, host);
        let entry = hostMap.get(host);
        if (entry) {
          if (isProt) entry.protected = true;
        } else {
          entry = { host, protected: isProt, label: undefined };
          hostMap.set(host, entry);
          entries.push(entry);
        }
      }
      const len = entries.length;
      if (len === 0) continue;

      let isSettingsMenu = false;
      for (let i = 0; i < len; i++) {
        const lbl = getCleanLabel(entries[i].host);
        entries[i].label = lbl;
        if (SETTINGS_SIGNATURE_RE.test(lbl)) {
          isSettingsMenu = true;
          break;
        }
      }

      if (isSettingsMenu) {
        for (let i = 0; i < len; i++) {
          const entry = entries[i];
          if (entry.protected) continue;
          const lbl = entry.label !== undefined ? entry.label : getCleanLabel(entry.host);
          if (!SETTINGS_KEEP_RE.test(lbl)) hideEl(entry.host);
        }
        const dividers = panel.querySelectorAll("mat-divider, .mat-divider, hr");
        for (let d = 0; d < dividers.length; d++) {
          if (isOwnedByPanel(dividers[d], panel)) hideEl(dividers[d]);
        }
      } else {
        for (let i = 0; i < len; i++) {
          const entry = entries[i];
          if (entry.protected) continue;
          const lbl = entry.label !== undefined ? entry.label : getCleanLabel(entry.host);
          if (HIDE_NON_SETTINGS_MENU_LABELS.has(lbl)) hideEl(entry.host);
        }
      }
    }
  }

  function scanDisclaimerSiblings(container, skipChild, allowEmptyObserve) {
    for (let c = container.firstElementChild; c; c = c.nextElementSibling) {
      if (c === skipChild || isHidden(c) || isSkipNode(c)) continue;
      const tag = c.tagName;
      if (
        tag === "INFINITE-SCROLLER" ||
        tag === "CHAT-WINDOW-CONTENT" ||
        tag === "MAIN" ||
        hasClass(c, "chat-history") ||
        hasClass(c, "chat-container")
      ) {
        continue;
      }
      if (c.querySelector('textarea, [contenteditable="true"], input-area-v2, model-response, user-query, infinite-scroller')) {
        continue;
      }
      const sig = fastTextSig(c);
      if (disclaimerSigCache.get(c) === sig) continue;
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

    let inp = cachedInputEl && cachedInputEl.isConnected ? cachedInputEl : null;
    if (!inp || inp.tagName === "INPUT-CONTAINER") {
      const inner = document.querySelector("input-area-v2");
      if (inner) inp = inner;
      else if (!inp) inp = document.querySelector("input-container");
      if (!inp) return;
      cachedInputEl = inp;
    }
    let child = inp;
    let container = inp.parentElement;
    if (!container) return;
    cachedInputParent = container;

    for (let hop = 0; hop < 3 && container && container.nodeType === 1; hop++) {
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

  function findUpsellHost(btn) {
    for (let cur = btn, d = 0; cur && cur.nodeType === 1 && d < 5; cur = cur.parentElement, d++) {
      if (UPSELL_TAGS.has(cur.tagName)) return cur;
    }
    return btn;
  }

  function cleanHeader(scope) {
    if (isRawUi()) return;
    const root = scope && scope.nodeType === 1 ? scope : document;
    let hdrs = null;
    if (root !== document) {
      for (let cur = root; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (isHeaderEl(cur)) { hdrs = [cur]; break; }
      }
    }
    if (!hdrs && root.querySelectorAll) hdrs = root.querySelectorAll(HEADER_SEL);
    if (!hdrs || hdrs.length === 0) return;

    cachedHeader = hdrs[0];
    for (let i = 0; i < hdrs.length; i++) {
      const hdr = hdrs[i];
      observeTextRoot(hdr);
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
        const sig = aria + "|" + fastTextSig(btn);
        if (headerSigCache.get(btn) === sig) continue;
        headerSigCache.set(btn, sig);

        const href = btn.tagName === "A" ? btn.getAttribute("href") || "" : "";
        if (href.indexOf("accounts.google.com") !== -1) continue;
        const lbl = getCleanLabel(btn);
        if (HEADER_UPSELL_RE.test(lbl)) hideEl(findUpsellHost(btn));
      }
    }
  }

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
      if (cur === cachedOverlay) { zone = ZONE_OVERLAY; matched = cur; break; }
      if (NAV_ROOT_TAGS.has(tag)) { zone = ZONE_NAV; matched = cur; break; }
      if (cur === cachedHeader || HEADER_TAGS.has(tag)) { cachedHeader = cur; zone = ZONE_HEADER; matched = cur; break; }
      if (tag === "HALLUCINATION-DISCLAIMER") { zone = ZONE_DISCLAIMER; matched = cur; break; }
      if (tag === "INPUT-AREA-V2" || (cachedInputEl && cur === cachedInputEl && tag !== "INPUT-CONTAINER")) {
        zone = ZONE_OTHER;
        break;
      }
      if (cur === cachedInputParent || tag === "INPUT-GRADIENT" || tag === "INPUT-CONTAINER") {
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
          cachedOverlay = cur;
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
        if (role === "banner") { cachedHeader = cur; zone = ZONE_HEADER; matched = cur; break; }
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
    if (cachedInputParent && cachedInputParent.isConnected) return false;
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
          cachedOverlay = n;
          observeTextRoot(n);
          mutFlags.overlay = true;
          continue;
        }
        if (isMenuPanel(n)) { observeTextRoot(n); mutFlags.overlay = true; continue; }
        if (isNavRoot(n)) { mutFlags.sidenavCheck = true; observeTextRoot(n); pushUnique(navBatch, n); continue; }
        if (isHeaderEl(n)) { cachedHeader = n; observeTextRoot(n); pushUnique(headerBatch, n); continue; }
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
    scopedTextObs = new MutationObserver(onMutations);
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
      if (!domDirty && cachedHeader && cachedHeader.isConnected && cachedInputParent && cachedInputParent.isConnected) {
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
