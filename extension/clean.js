(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  let cachedDocEl = document.documentElement;
  const docEl = () => cachedDocEl || (cachedDocEl = document.documentElement);
  const isRawUi = () => {
    const de = docEl();
    return !!(de && de.classList.contains("gl-raw-ui"));
  };

  try {
    const de = docEl();
    if (de && !de.classList.contains("gl-raw-ui") && localStorage.getItem("gl_raw_ui") === "1") {
      de.classList.add("gl-raw-ui");
    }
  } catch (_) {}

  const state = {
    cachedOverlay: null,
    cachedHeader: null,
    cachedInputEl: null,
    cachedInputParent: null,
    mainObs: null,
    scopedTextObs: null
  };

  const hiddenEls = new WeakSet();
  const navSigCache = new WeakMap();
  const headerSigCache = new WeakMap();
  const disclaimerSigCache = new WeakMap();
  const menuSigCache = new WeakMap();
  const observedTextRoots = new WeakSet();
  const observedSpine = new WeakSet();
  const observedSubtrees = new WeakSet();
  const descStack = [];
  const navStack = [];
  const spineStack = [];

  const NAV_ROOT_TAGS = new Set(["BARD-SIDENAV", "SIDE-NAVIGATION-V2", "MAT-SIDENAV", "NAV"]);
  const HEADER_TAGS = new Set(["HEADER", "TOP-BAR-ACTIONS"]);
  const ALWAYS_HIDE_NAV_TAGS = new Set([
    "MY-STUFF-SIDE-NAV-ENTRY-BUTTON",
    "BOT-LIST-SIDE-NAV-ENTRY-BUTTON",
    "GEMS-LIST-SIDE-NAV-ENTRY",
    "SIDE-NAV-ACTIVITY-BUTTON",
    "G1-DYNAMIC-UPSELL-BUTTON",
    "M10N-BUTTON",
    "REFERRAL-BUTTON",
    "DESKTOP-GET-APP-BUTTON"
  ]);
  const SHARED_NAV_TAGS = [
    ...ALWAYS_HIDE_NAV_TAGS,
    "GEM-NAV-LIST-ITEM",
    "SIDE-NAV-ACTION-BUTTON",
    "SIDE-NAV-ENTRY-BUTTON"
  ];
  const NAV_ROW_TAGS = new Set([...SHARED_NAV_TAGS, "MAT-LIST-ITEM", "LI"]);
  const NAV_ITEM_TAGS = new Set([...SHARED_NAV_TAGS, "A", "BUTTON", "GEM-BUTTON", "GEM-ICON-BUTTON"]);
  const SKIP_SUBTREE_TAGS = new Set([
    "CONVERSATIONS-LIST", "MESSAGE-CONTENT", "MODEL-RESPONSE", "USER-QUERY",
    "RESPONSE-CONTAINER", "MARKDOWN", "CODE-BLOCK", "XAP-CODE-EDITOR", "PRE",
    "RICH-TEXTAREA", "MODEL-THOUGHTS", "THINKING-CARD", "STRUCTURED-CONTENT-CONTAINER",
    "USER-QUERY-CONTENT", "RESPONSE-ELEMENT", "MESSAGE-ACTIONS", "TABLE-BLOCK",
    "BARD-AVATAR", "LOTTIE-ANIMATION", "GENERATED-IMAGE", "GENERATED-VIDEO", "SINGLE-IMAGE",
    "MATH", "CANVAS", "AUDIO", "VIDEO", "IFRAME",
    "HEAD", "NOSCRIPT", "TEMPLATE", "TITLE", "BASE",
    "SCRIPT", "STYLE", "SVG", "LINK", "META"
  ]);
  const INPUT_TAGS = new Set(["INPUT-AREA-V2", "INPUT-CONTAINER"]);
  const LOCATION_TAGS = new Set(["LOCATION-FOOTER", "SIDE-NAV-LOCATION-FOOTER"]);
  const UPSELL_TAGS = new Set(["UPSELL-BUTTON", "G1-DYNAMIC-UPSELL-BUTTON", "M10N-BUTTON", "REFERRAL-BUTTON"]);

  const ICON_CLASSES = ["mat-icon", "google-symbols", "material-icons", "material-symbols-outlined"];
  const RIPPLE_CLASSES = [
    "mat-ripple-element", "mat-mdc-button-ripple", "mat-mdc-button-persistent-ripple",
    "mdc-button__ripple", "mdc-icon-button__ripple", "mat-mdc-focus-indicator", "mat-mdc-button-touch-target"
  ];

  const NAV_ROOT_SEL = 'bard-sidenav, side-navigation-v2, mat-sidenav, nav, [role="navigation"]';
  const HEADER_SEL = 'header, top-bar-actions, [role="banner"]';
  const MENU_PANEL_SEL = '[role="menu"], .mat-mdc-menu-panel, gem-menu, .mobile-settings-and-help-menu, mat-bottom-sheet-container';
  const MENU_ITEM_SEL = '[role="menuitem"], .mat-mdc-menu-item, a[mat-menu-item], button[mat-menu-item], gem-menu-item, mat-list-item, .mat-mdc-list-item, a[mat-list-item], button[mat-list-item]';
  const DISCLAIMER_SEL = 'hallucination-disclaimer, .disclaimer-container, .bottom-disclaimer, [data-test-id*="disclaimer"]';
  const DISCLAIMER_OR_INPUT_SEL = DISCLAIMER_SEL + ", input-area-v2, input-container";

  const GOOGLE_APPS_RE = /applications google|google apps/i;
  const GOOGLE_ACCOUNT_RE = /compte google|google account/i;
  const ACCOUNT_GUARD_SEL = 'img, [href*="accounts.google.com"], iframe[src*="/widget/account"]';
  const ACCOUNT_WIDGET_SEL =
    '[href*="accounts.google.com"], iframe[src*="/widget/account"], img[src*="googleusercontent.com"], a[aria-label*="Compte Google" i], button[aria-label*="Compte Google" i], a[aria-label*="Google Account" i], button[aria-label*="Google Account" i]';

  const PROTECT_TESTIDS = new Set([
    "side-nav-sparkle-button", "project-item-button-gem", "personal-context-button",
    "mobile-personal-context-button", "projects-side-nav-entry-button",
    "desktop-usage-metrics-button", "mobile-usage-metrics-button", "desktop-theme-menu-button",
    "desktop-manage-subscription-button", "mobile-manage-subscription-button",
    "mobile-open-settings"
  ]);
  const HIDE_LABELS = new Set([
    "étudiants", "students", "images", "vidéos", "videos", "bibliothèque", "library",
    "mes contenus", "my stuff", "labs", "personnaliser", "personalize", "customize", "gems",
    "activité", "activity", "activité dans les applications gemini", "gemini apps activity",
    "code", "coder", "aide", "help", "envoyer des commentaires", "send feedback",
    "mises à jour", "updates", "pour les entreprises", "for business",
    "à propos de gemini", "about gemini", "abonnements", "subscriptions",
    "télécharger l'appli", "télécharger l’appli", "télécharger l'application", "télécharger l’application",
    "télécharger l'appli gemini", "télécharger l’appli gemini", "appli gemini",
    "get app", "get the app", "download app", "download the app",
    "download gemini app", "get gemini app", "gemini app"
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
    "extension", "campaign", "enterprise", "download", "get_app", "install_mobile"
  ]);
  const HIDE_NON_SETTINGS_MENU_LABELS = new Set([
    "activité", "activité dans les applications gemini", "gemini apps activity"
  ]);

  const CONV_HREF_RE = /\/(app|notebook|project|gem)\/[a-zA-Z0-9_-]{4,}/;
  const HEADER_UPSELL_RE = /^(?:passer à |essayer gemini|mettre à niveau|upgrade to |try gemini|upgrade$)/;
  const SETTINGS_SIGNATURE_RE =
    /^(contexte personnel|personal context|limites d['’]utilisation|usage limits|gérer l['’]abonnement|manage subscription|afficher les abonnements|view subscriptions|importer la mémoire|import memory|actions programmées|scheduled actions|vos liens publics|your public links|gemini notebook|filigrane multimédia|media watermark|raccourcis clavier|keyboard shortcuts)/i;
  const SETTINGS_KEEP_RE =
    /^(thème|theme|contexte personnel|personal context|gérer l['’]abonnement|manage subscription|limites d['’]utilisation|usage limits)(?=$|[^\p{L}\p{N}_])/iu;
  const PROTECT_LABEL_RE =
    /paramètres|settings|nouvelle|new chat|rechercher|search|menu principal|main menu|barre latérale|sidebar|développer|réduire|collapse|expand|temporaire|temporary|gérer l['’]abonnement|manage subscription/i;
  const HIDE_META_RE =
    /(?:^|[^\p{L}\p{N}_])(étudiants|students|bibliothèque|library|mes contenus|my stuff|labs|personnaliser|personalize|customize|gems|activité|activity|vidéos|videos|images|envoyer des commentaires|send feedback|pour les entreprises|for business|à propos de gemini|about gemini|télécharger l['’]appli(?:cation)?|appli gemini|get (?:the )?(?:gemini )?app|download (?:the )?(?:gemini )?app)(?=$|[^\p{L}\p{N}_])/iu;
  const HIDE_TESTID_RE =
    /activity|my-stuff|mystuff|library|student|labs|personalize|customize|gems|bot-list|upsell|upgrade|promo|media-library|explore-gems|images-side-nav|videos-side-nav|learn-side-nav|your-day-side-nav|agent-all-tasks-side-nav|agent-schedules-side-nav|try-bard-advanced-button|personal-intelligence-button|help-and-support|send-feedback|gemini-enterprise|gemini-developer|side-nav-sparkle-badge|import-hub-settings|notebook-lm|get-app|download-app|open-gemini-app|open-about-gemini|open-for-business|open-subscriptions|tool-upgrade-banner/i;
  const HIDE_HREF_RE =
    /\/(mystuff|library|students|labs|images|videos|personalize|gems|code|customize|business|learning)(\/|$|\?)/i;
  const LOCATION_BTN_RE = /mettre à jour la position|update location/i;
  const LOCATION_STOP_RE = /paramètres|settings|nouvelle|new chat/i;
  const DISCLAIMER_TEXT_RE =
    /gemini est une ia et peut se tromper|votre confidentialité et gemini|gemini can make mistakes|gemini may display inaccurate|your privacy\s*(&|and)\s*gemini/i;

  const isHidden = (el) => hiddenEls.has(el);
  const hideEl = (el) => {
    if (!el || hiddenEls.has(el)) return;
    hiddenEls.add(el);
    if (el.getAttribute("data-gl-hidden") !== "1") el.setAttribute("data-gl-hidden", "1");
  };
  const hasClass = (el, cls) => !!(el.classList && el.classList.contains(cls));
  const hasAnyClass = (cl, list) => {
    if (!cl || cl.length === 0) return false;
    for (let i = 0; i < list.length; i++) if (cl.contains(list[i])) return true;
    return false;
  };
  const isIconClass = (cl) => hasAnyClass(cl, ICON_CLASSES);
  const isRippleOrDecor = (el) => hasAnyClass(el.classList, RIPPLE_CLASSES);
  const isNavRoot = (el) => NAV_ROOT_TAGS.has(el.tagName) || el.getAttribute("role") === "navigation";
  const isHeaderEl = (el) => HEADER_TAGS.has(el.tagName) || el.getAttribute("role") === "banner";
  const isNavItem = (el) =>
    NAV_ITEM_TAGS.has(el.tagName) ||
    el.getAttribute("role") === "button" ||
    hasClass(el, "mat-mdc-list-item") ||
    (el.tagName === "MAT-LIST-ITEM" && el.childElementCount === 0);
  const isNavRow = (el) =>
    NAV_ROW_TAGS.has(el.tagName) ||
    hasClass(el, "side-nav-entry-container") ||
    hasClass(el, "mavatar-signed-in-get-app-button-container");
  const isMenuPanel = (el) =>
    el.tagName === "GEM-MENU" ||
    el.tagName === "MAT-BOTTOM-SHEET-CONTAINER" ||
    el.getAttribute("role") === "menu" ||
    hasClass(el, "mat-mdc-menu-panel") ||
    hasClass(el, "mobile-settings-and-help-menu");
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
      (cl.contains("conversation-container") ||
        cl.contains("conversations-container") ||
        cl.contains("conversation-turn") ||
        cl.contains("katex"))
    ) {
      return true;
    }
    if (isChatScroller(el, tag, cl) || el.getAttribute("contenteditable") === "true") return true;
    const tid = el.getAttribute("data-test-id");
    return tid === "all-conversations" || tid === "conversation";
  }

  function isOverlayNoise(el) {
    if (el.tagName === "MAT-TOOLTIP-COMPONENT" || isRippleOrDecor(el)) return true;
    const cl = el.classList;
    if (!cl || cl.length === 0) return false;
    if (cl.contains("cdk-overlay-backdrop") || cl.contains("mat-mdc-tooltip") || cl.contains("cdk-visually-hidden")) {
      return true;
    }
    if (cl.contains("cdk-overlay-pane")) {
      const fc = el.firstElementChild;
      return !!(fc && !fc.nextElementSibling && fc.tagName === "MAT-TOOLTIP-COMPONENT");
    }
    return false;
  }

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
        if (candidate !== btn && candidate.querySelector && candidate.querySelector(ACCOUNT_GUARD_SEL)) return btn;
        return candidate;
      }
      if (p.tagName !== "DIV" || isHeaderEl(p)) return btn;
      candidate = p;
    }
    return btn;
  }

  const ATTR_FILTER = [
    "href", "routerlink", "ng-reflect-router-link", "aria-label", "data-test-id",
    "fonticon", "data-mat-icon-name", "svgicon", "icon", "mattooltip", "title"
  ];
  const SPINE_OBS_OPTS = { childList: true, attributes: true, attributeFilter: ATTR_FILTER };
  const SUBTREE_OBS_OPTS = { childList: true, subtree: true, attributes: true, attributeFilter: ATTR_FILTER };

  function observeTextRoot(el) {
    const obs = state.scopedTextObs;
    if (!obs || !el || el.nodeType !== 1 || observedTextRoots.has(el)) return;
    observedTextRoots.add(el);
    try {
      obs.observe(el, { characterData: true, subtree: true });
    } catch (_) {}
  }

  function observeSubtree(el) {
    const obs = state.mainObs;
    if (!obs || !el || el.nodeType !== 1 || observedSubtrees.has(el)) return;
    observedSubtrees.add(el);
    observedSpine.add(el);
    try {
      obs.observe(el, SUBTREE_OBS_OPTS);
    } catch (_) {}
  }

  const isZoneSubtreeRoot = (el) =>
    isNavRoot(el) || isHeaderEl(el) || hasClass(el, "cdk-overlay-container") || isMenuPanel(el);

  const isSpineStopNode = (el) => isSkipNode(el) || el.tagName === "INPUT-AREA-V2";

  // Attach shallow childList/attribute observers only to structural shell nodes,
  // stopping strictly before chat/streaming subtrees (infinite-scroller, model-response,
  // markdown, input-area-v2) so Blink delivers 0 MutationRecords during AI token streaming.
  function attachShellObservers(root) {
    const obs = state.mainObs;
    if (!obs || !root || root.nodeType !== 1) return;
    spineStack.length = 0;
    spineStack.push(root);
    let budget = 256;
    try {
      while (spineStack.length > 0 && --budget >= 0) {
        const el = spineStack.pop();
        if (!el || el.nodeType !== 1 || isHidden(el) || isSpineStopNode(el) || observedSubtrees.has(el)) continue;
        if (isZoneSubtreeRoot(el)) {
          observeSubtree(el);
          continue;
        }
        if (!observedSpine.has(el)) {
          observedSpine.add(el);
          try {
            obs.observe(el, SPINE_OBS_OPTS);
          } catch (_) {}
        }
        for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
          if (!observedSubtrees.has(c) && !isHidden(c) && !isSpineStopNode(c)) {
            spineStack.push(c);
          }
        }
      }
    } finally {
      spineStack.length = 0;
    }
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

  let sigH = 0, sigLen = 0, sigNodes = 0;
  function walkTextSig(node) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) {
        const v = c.nodeValue;
        if (v.length > 0) { sigLen += v.length; sigH = hashText(sigH, v); }
      } else if (c.nodeType === 1 && ++sigNodes <= 48) {
        walkTextSig(c);
      }
    }
  }

  function fastTextSig(el) {
    const first = el.firstChild;
    if (!first) return "0:0";
    if (first.nodeType === 3 && !first.nextSibling) {
      const v = first.nodeValue;
      return v.length ? v.length + ":" + hashText(0, v) : "0:0";
    }
    sigH = 0; sigLen = 0; sigNodes = 0;
    walkTextSig(el);
    return sigLen + ":" + sigH;
  }

  let shortOut = "", shortNodes = 0, shortMax = 0;
  function walkShortText(node) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) {
        const v = c.nodeValue;
        if (v) {
          shortOut += v;
          if (shortOut.length > shortMax) return false;
        }
      } else if (c.nodeType === 1 && (++shortNodes > 64 || !walkShortText(c))) {
        return false;
      }
    }
    return true;
  }

  function getShortText(el, maxLen) {
    const first = el.firstChild;
    if (!first) return "";
    if (first.nodeType === 3 && !first.nextSibling) {
      const v = first.nodeValue;
      if (!v) return "";
      return v.length > maxLen ? null : v.trim();
    }
    shortOut = ""; shortNodes = 0; shortMax = maxLen;
    const ok = walkShortText(el);
    const res = ok ? shortOut.trim() : null;
    shortOut = "";
    return res;
  }

  const WS_COLLAPSE_RE = /\s{2,}|[^\S ]/;
  const normalizeLabel = (s) => {
    const t = s.trim();
    if (!t) return "";
    return (WS_COLLAPSE_RE.test(t) ? t.replace(/\s+/g, " ") : t).toLowerCase();
  };

  let labelOut = "", labelRoot = null;
  function walkCleanLabel(node) {
    if (node.nodeType === 3) { labelOut += node.nodeValue; return; }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (tag === "MAT-ICON" || tag === "GEM-ICON" || tag === "SVG" || tag === "STYLE" || tag === "SCRIPT") return;
    if (node !== labelRoot && isSubmenuBoundary(node)) return;
    if (node.getAttribute("aria-hidden") === "true" || isIconClass(node.classList)) return;
    for (let c = node.firstChild; c; c = c.nextSibling) walkCleanLabel(c);
  }

  function getCleanLabel(el) {
    const first = el.firstChild;
    if (!first) return "";
    if (first.nodeType === 3 && !first.nextSibling) {
      const tag = el.tagName;
      if (tag === "MAT-ICON" || tag === "GEM-ICON" || tag === "SVG" || tag === "STYLE" || tag === "SCRIPT") return "";
      if (el.getAttribute("aria-hidden") === "true" || isIconClass(el.classList)) return "";
      return normalizeLabel(first.nodeValue);
    }
    labelOut = ""; labelRoot = el;
    walkCleanLabel(el);
    const res = normalizeLabel(labelOut);
    labelOut = ""; labelRoot = null;
    return res;
  }

  const EMPTY_NODES = [];
  function topLevelNodes(list) {
    const len = list.length;
    if (len === 0) return EMPTY_NODES;
    if (len === 1) return [list[0]];
    const set = new Set(list);
    const out = [];
    for (let i = 0; i < len; i++) {
      let nested = false;
      for (let p = list[i].parentElement; p; p = p.parentElement) {
        if (set.has(p)) { nested = true; break; }
      }
      if (!nested) out.push(list[i]);
    }
    return out;
  }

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

  const ICON_NONE = 0, ICON_HIDE = 1, ICON_PROTECT = 2;

  function inspectRowIcons(row) {
    if (!row.firstElementChild) return ICON_NONE;
    let stateCode = ICON_NONE;
    walkDescendants(row, 64, (ic) => {
      const fi =
        ic.getAttribute("fonticon") ||
        ic.getAttribute("data-mat-icon-name") ||
        ic.getAttribute("svgicon") ||
        ic.getAttribute("icon");
      if (ic.tagName !== "GEM-ICON" && ic.tagName !== "MAT-ICON" && !fi && !isIconClass(ic.classList)) return false;
      const r1 = fi || ic.getAttribute("name");
      if (r1) {
        const n1 = r1.trim().toLowerCase();
        if (PROTECT_ICONS.has(n1)) { stateCode = ICON_PROTECT; return true; }
        if (HIDE_ICONS.has(n1)) stateCode = ICON_HIDE;
      }
      const r2 = getShortText(ic, 40);
      if (r2) {
        const n2 = r2.toLowerCase();
        if (PROTECT_ICONS.has(n2)) { stateCode = ICON_PROTECT; return true; }
        if (HIDE_ICONS.has(n2)) stateCode = ICON_HIDE;
      }
      return false;
    });
    return stateCode;
  }

  function appendMetaAttrs(t, parts) {
    let found = false;
    const a = t.getAttribute("aria-label");
    if (a) { parts.push(a); found = true; }
    const m = t.getAttribute("mattooltip");
    if (m) { parts.push(m); found = true; }
    const ti = t.getAttribute("title");
    if (ti) { parts.push(ti); found = true; }
    return found;
  }

  function getAttrMeta(el, row, elAria, elTip, elTitle) {
    const parts = [];
    if (elAria) parts.push(elAria);
    if (elTip) parts.push(elTip);
    if (elTitle) parts.push(elTitle);
    if (row !== el) appendMetaAttrs(row, parts);
    if (el.firstElementChild) walkDescendants(el, 48, (cur) => appendMetaAttrs(cur, parts));
    return parts.length > 0 ? parts.join(" ").trim().toLowerCase() : "";
  }

  const readHrefAttr = (t) =>
    t.getAttribute("href") || t.getAttribute("routerlink") || t.getAttribute("ng-reflect-router-link") || "";

  function getHref(el, row, elHref, ancestorHref) {
    let h = elHref || (row !== el ? readHrefAttr(row) : "");
    if (h) return h.toLowerCase();
    if (el.tagName !== "A" && el.firstElementChild) {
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

  const GET_APP_CLASSES = [
    "mavatar-signed-in-get-app-button-container",
    "mavatar-get-app-button",
    "mavatar-get-app-icon-button",
    "mavatar-download-button"
  ];

  function processNavEl(el) {
    if (isHidden(el)) return true;
    const row = resolveNavRow(el);
    if (!row) return false;

    if (
      ALWAYS_HIDE_NAV_TAGS.has(el.tagName) ||
      ALWAYS_HIDE_NAV_TAGS.has(row.tagName) ||
      hasAnyClass(el.classList, GET_APP_CLASSES) ||
      hasAnyClass(row.classList, GET_APP_CLASSES)
    ) {
      hideEl(row);
      return true;
    }

    const tid1 = el.getAttribute("data-test-id") || "";
    const tid2 = row !== el ? row.getAttribute("data-test-id") || "" : "";
    if ((tid1 && PROTECT_TESTIDS.has(tid1)) || (tid2 && PROTECT_TESTIDS.has(tid2))) return false;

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
      if (tag === "LI" || tag === "GEM-MENU-ITEM" || tag === "KEYBOARD-SHORTCUTS-SETTINGS-MENU-ITEM" || tag === "MAT-LIST-ITEM") return cur;
      if (cur.getAttribute("role") === "menuitem" || hasClass(cur, "mat-mdc-menu-item") || hasClass(cur, "mat-mdc-list-item")) fallback = cur;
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
    if (!state.cachedOverlay || !state.cachedOverlay.isConnected) {
      state.cachedOverlay = document.querySelector(".cdk-overlay-container");
    }
    const overlay = state.cachedOverlay;
    if (overlay) { observeSubtree(overlay); observeTextRoot(overlay); }
    const panels = overlay
      ? overlay.childElementCount === 0
        ? null
        : overlay.querySelectorAll(MENU_PANEL_SEL)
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
      if (entries.length === 0) continue;

      let isSettingsMenu = false;
      for (let i = 0; i < entries.length; i++) {
        const lbl = getCleanLabel(entries[i].host);
        entries[i].label = lbl;
        if (SETTINGS_SIGNATURE_RE.test(lbl)) { isSettingsMenu = true; break; }
      }

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.protected) continue;
        const lbl = entry.label !== undefined ? entry.label : getCleanLabel(entry.host);
        if (isSettingsMenu ? !SETTINGS_KEEP_RE.test(lbl) : HIDE_NON_SETTINGS_MENU_LABELS.has(lbl)) {
          hideEl(entry.host);
        }
      }
      if (isSettingsMenu) {
        const dividers = panel.querySelectorAll("mat-divider, .mat-divider, hr");
        for (let d = 0; d < dividers.length; d++) {
          if (isOwnedByPanel(dividers[d], panel)) hideEl(dividers[d]);
        }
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
      if (c.querySelector('textarea, [contenteditable="true"], input-area-v2, model-response, user-query, infinite-scroller')) continue;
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
    let inp = state.cachedInputEl && state.cachedInputEl.isConnected ? state.cachedInputEl : null;
    if (!inp || inp.tagName === "INPUT-CONTAINER") {
      const inner = document.querySelector("input-area-v2");
      if (inner) inp = inner;
      else if (!inp) inp = document.querySelector("input-container");
      if (!inp) return;
      state.cachedInputEl = inp;
    }
    let child = inp;
    let container = inp.parentElement;
    if (!container) return;
    state.cachedInputParent = container;

    for (let hop = 0; hop < 3 && container && container.nodeType === 1; hop++) {
      attachShellObservers(container);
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

    state.cachedHeader = hdrs[0];
    for (let i = 0; i < hdrs.length; i++) {
      const hdr = hdrs[i];
      observeSubtree(hdr);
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
    for (let i = 0; i < roots.length; i++) {
      observeSubtree(roots[i]);
      observeTextRoot(roots[i]);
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
      if (isNavRoot(cur)) { zone = ZONE_NAV; matched = cur; break; }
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

  const hasRelevant = (nodes, ignore) => {
    for (let j = 0; j < nodes.length; j++) {
      if (nodes[j].nodeType !== 1 || !ignore(nodes[j])) return true;
    }
    return false;
  };

  const pushNav = (el) => {
    if (el && !isHidden(el) && !navBatchSet.has(el)) {
      navBatchSet.add(el);
      navBatch.push(el);
    }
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

  function handleNavAddedNodes(added, target, matched) {
    if (matched) observeTextRoot(matched);
    for (let j = 0; j < added.length; j++) {
      const n = added[j];
      if (n.nodeType === 1) {
        if (isHidden(n) || isSkipNode(n) || isRippleOrDecor(n)) continue;
        if (n.childElementCount === 0) {
          if (isNavItem(n) || isLocationNode(n)) pushNav(n);
          else if (n.firstChild || n.tagName === "MAT-ICON" || n.tagName === "GEM-ICON" || isIconClass(n.classList)) {
            queueNavHost(target, false);
          }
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
        if (!ssrPlaceholderDone) {
          if (n.tagName === "INPUT-AREA-V2") ssrPlaceholderDone = true;
          else if (n.tagName === "TEXTAREA" || n.childElementCount > 0) syncSsrPlaceholder(n);
        }
        if (hasClass(n, "cdk-overlay-container")) {
          state.cachedOverlay = n; observeSubtree(n); observeTextRoot(n); mutFlags.overlay = true; continue;
        }
        if (isMenuPanel(n)) { observeSubtree(n); observeTextRoot(n); mutFlags.overlay = true; continue; }
        if (isNavRoot(n)) { observeSubtree(n); observeTextRoot(n); pushNav(n); continue; }
        if (isHeaderEl(n)) { state.cachedHeader = n; observeSubtree(n); observeTextRoot(n); pushHeader(n); continue; }
        if (isDisclaimerNode(n)) { hideEl(n); continue; }
        attachShellObservers(n);
        if (n.childElementCount === 0) {
          if (INPUT_TAGS.has(n.tagName)) mutFlags.disclaimer = true;
          continue;
        }
        if (!mutFlags.overlay && n.querySelector(MENU_PANEL_SEL)) mutFlags.overlay = true;

        const rawNavs = n.querySelectorAll(NAV_ROOT_SEL);
        if (rawNavs.length > 0) {
          const navs = topLevelNodes(rawNavs);
          for (let k = 0; k < navs.length; k++) { observeSubtree(navs[k]); observeTextRoot(navs[k]); pushNav(navs[k]); }
        }
        const rawHdrs = n.querySelectorAll(HEADER_SEL);
        if (rawHdrs.length > 0) {
          const hdrs = topLevelNodes(rawHdrs);
          for (let k = 0; k < hdrs.length; k++) { observeSubtree(hdrs[k]); observeTextRoot(hdrs[k]); pushHeader(hdrs[k]); }
        }

        if (
          !mutFlags.disclaimer &&
          (INPUT_TAGS.has(n.tagName) || n.querySelector(DISCLAIMER_OR_INPUT_SEL) || (target && target.nodeType === 1 && hasDirectInputChild(target)))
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
          walkNav(x);
        }
      } finally {
        navBatch.length = 0;
        navBatchSet.clear();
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
      let lastTarget = null, lastZone = -1, lastMatched = null;
      try {
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          const type = m.type || "childList";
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
          if (zone === ZONE_NAV) handleNavAddedNodes(added, target, matched);
          else handleOtherAddedNodes(added, target);
        }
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
      if (!domDirty && state.cachedHeader && state.cachedHeader.isConnected && state.cachedInputParent && state.cachedInputParent.isConnected) {
        return;
      }
      fullPass();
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
