(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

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
  const GET_APP_CLASSES = [
    "mavatar-signed-in-get-app-button-container",
    "mavatar-get-app-button",
    "mavatar-get-app-icon-button",
    "mavatar-download-button"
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
    /activity|my-stuff|mystuff|library|student|labs|personalize|customize|gems|bot-list|upsell|upgrade|promo|media-library|explore-gems|images-side-nav|videos-side-nav|learn-side-nav|your-day-side-nav|agent-all-tasks-side-nav|agent-schedules-side-nav|overflow-side-nav-entry-button|overflow-popover-menu|try-bard-advanced-button|personal-intelligence-button|help-and-support|send-feedback|gemini-enterprise|gemini-developer|side-nav-sparkle-badge|import-hub-settings|notebook-lm|get-app|download-app|open-gemini-app|open-about-gemini|open-for-business|open-subscriptions|tool-upgrade-banner/i;
  const HIDE_HREF_RE =
    /\/(mystuff|library|students|labs|images|videos|personalize|gems|code|customize|business|learning)(\/|$|\?)/i;
  const LOCATION_BTN_RE = /mettre à jour la position|update location/i;
  const LOCATION_STOP_RE = /paramètres|settings|nouvelle|new chat/i;
  const DISCLAIMER_TEXT_RE =
    /gemini est une ia et peut se tromper|votre confidentialité et gemini|gemini can make mistakes|gemini may display inaccurate|your privacy\s*(&|and)\s*gemini/i;

  const ATTR_FILTER = [
    "href", "routerlink", "ng-reflect-router-link", "aria-label", "data-test-id",
    "fonticon", "data-mat-icon-name", "svgicon", "icon", "mattooltip", "title"
  ];
  const SPINE_OBS_OPTS = { childList: true, attributes: true, attributeFilter: ATTR_FILTER };
  const SUBTREE_OBS_OPTS = { childList: true, subtree: true, attributes: true, attributeFilter: ATTR_FILTER };

  const ICON_NONE = 0, ICON_HIDE = 1, ICON_PROTECT = 2;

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
    const tag = el.tagName;
    if (
      tag === "MAT-TOOLTIP-COMPONENT" ||
      tag === "MAT-SNACK-BAR-CONTAINER" ||
      tag === "SNACK-BAR-CONTAINER" ||
      tag === "CDK-LIVE-ANNOUNCER-ELEMENT" ||
      isRippleOrDecor(el)
    ) {
      return true;
    }
    const cl = el.classList;
    if (!cl || cl.length === 0) return false;
    if (
      cl.contains("cdk-overlay-backdrop") ||
      cl.contains("mat-mdc-tooltip") ||
      cl.contains("cdk-visually-hidden") ||
      cl.contains("cdk-live-announcer-element")
    ) {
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

  function findUpsellHost(btn) {
    for (let cur = btn, d = 0; cur && cur.nodeType === 1 && d < 5; cur = cur.parentElement, d++) {
      if (UPSELL_TAGS.has(cur.tagName)) return cur;
    }
    return btn;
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

  const hashInt = (h, v) => (((h << 5) - h + v) | 0);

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

  const hashStr = (h, s) => (s ? hashText(hashInt(h, 31), s) : hashInt(h, 31));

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
    if (!first) return 0;
    if (first.nodeType === 3 && !first.nextSibling) {
      const v = first.nodeValue;
      return v.length ? hashInt(hashText(0, v), v.length) : 0;
    }
    sigH = 0; sigLen = 0; sigNodes = 0;
    walkTextSig(el);
    return hashInt(sigH, sigLen);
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
    const out = [];
    if (len <= 4) {
      for (let i = 0; i < len; i++) {
        let nested = false;
        for (let p = list[i].parentElement; p && !nested; p = p.parentElement) {
          for (let j = 0; j < len; j++) {
            if (j !== i && list[j] === p) { nested = true; break; }
          }
        }
        if (!nested) out.push(list[i]);
      }
      return out;
    }
    const set = new Set(list);
    for (let i = 0; i < len; i++) {
      let nested = false;
      for (let p = list[i].parentElement; p; p = p.parentElement) {
        if (set.has(p)) { nested = true; break; }
      }
      if (!nested) out.push(list[i]);
    }
    return out;
  }

  const descStack = [];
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

  function appendMetaAttrs(t, parts) {
    const a = t.getAttribute("aria-label");
    if (a) parts.push(a);
    const m = t.getAttribute("mattooltip");
    if (m) parts.push(m);
    const ti = t.getAttribute("title");
    if (ti) parts.push(ti);
  }

  const readHrefAttr = (t) =>
    t.getAttribute("href") || t.getAttribute("routerlink") || t.getAttribute("ng-reflect-router-link") || "";

  const metaParts = [];
  const rowInfo = { iconState: ICON_NONE, meta: "", href: "" };

  // Single-pass DFS gathering icon classification, meta attributes, and href for a nav row.
  function inspectRow(el, row, elAria, elTip, elTitle, elHref, ancestorHref) {
    metaParts.length = 0;
    if (elAria) metaParts.push(elAria);
    if (elTip) metaParts.push(elTip);
    if (elTitle) metaParts.push(elTitle);
    const same = row === el;
    if (!same) appendMetaAttrs(row, metaParts);

    let href = elHref || (!same ? readHrefAttr(row) : "");
    let needHref = !href && el.tagName !== "A";
    let iconState = ICON_NONE;

    if (row.childElementCount > 0) {
      walkDescendants(row, 64, (cur) => {
        const fi =
          cur.getAttribute("fonticon") ||
          cur.getAttribute("data-mat-icon-name") ||
          cur.getAttribute("svgicon") ||
          cur.getAttribute("icon");
        if (cur.tagName === "GEM-ICON" || cur.tagName === "MAT-ICON" || fi || isIconClass(cur.classList)) {
          const r1 = fi || cur.getAttribute("name");
          if (r1) {
            const n1 = r1.trim().toLowerCase();
            if (PROTECT_ICONS.has(n1)) { iconState = ICON_PROTECT; return true; }
            if (HIDE_ICONS.has(n1)) iconState = ICON_HIDE;
          }
          const r2 = getShortText(cur, 40);
          if (r2) {
            const n2 = r2.toLowerCase();
            if (PROTECT_ICONS.has(n2)) { iconState = ICON_PROTECT; return true; }
            if (HIDE_ICONS.has(n2)) iconState = ICON_HIDE;
          }
        }
        if (same || (el.contains && el.contains(cur))) {
          appendMetaAttrs(cur, metaParts);
          if (needHref && cur.tagName === "A") {
            const h = readHrefAttr(cur);
            if (h) { href = h; needHref = false; }
          }
        }
        return false;
      });
    }

    rowInfo.iconState = iconState;
    if (iconState === ICON_PROTECT) {
      rowInfo.meta = "";
      rowInfo.href = "";
      return rowInfo;
    }
    const finalHref = href || ancestorHref || "";
    rowInfo.meta = metaParts.length > 0 ? metaParts.join(" ").trim().toLowerCase() : "";
    rowInfo.href = finalHref ? finalHref.toLowerCase() : "";
    return rowInfo;
  }

  const isZoneSubtreeRoot = (el) =>
    isNavRoot(el) || isHeaderEl(el) || hasClass(el, "cdk-overlay-container") || isMenuPanel(el);
  const isSpineStopNode = (el) => isSkipNode(el) || el.tagName === "INPUT-AREA-V2";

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

  function hasDirectInputChild(el) {
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (INPUT_TAGS.has(c.tagName)) return true;
    }
    return false;
  }

  globalThis.__glCleanRules = Object.freeze({
    ALWAYS_HIDE_NAV_TAGS,
    INPUT_TAGS,
    GET_APP_CLASSES,
    NAV_ROOT_SEL,
    HEADER_SEL,
    MENU_PANEL_SEL,
    MENU_ITEM_SEL,
    DISCLAIMER_SEL,
    DISCLAIMER_OR_INPUT_SEL,
    GOOGLE_APPS_RE,
    GOOGLE_ACCOUNT_RE,
    PROTECT_TESTIDS,
    HIDE_LABELS,
    HIDE_NON_SETTINGS_MENU_LABELS,
    CONV_HREF_RE,
    HEADER_UPSELL_RE,
    SETTINGS_SIGNATURE_RE,
    SETTINGS_KEEP_RE,
    PROTECT_LABEL_RE,
    HIDE_META_RE,
    HIDE_TESTID_RE,
    HIDE_HREF_RE,
    LOCATION_BTN_RE,
    LOCATION_STOP_RE,
    DISCLAIMER_TEXT_RE,
    SPINE_OBS_OPTS,
    SUBTREE_OBS_OPTS,
    ICON_HIDE,
    ICON_PROTECT,
    hasClass,
    hasAnyClass,
    isIconClass,
    isRippleOrDecor,
    isNavRoot,
    isHeaderEl,
    isNavItem,
    isNavRow,
    isMenuPanel,
    isSubmenuBoundary,
    isZoneSubtreeRoot,
    isSpineStopNode,
    isOwnedByPanel,
    findMenuItemHost,
    isProtectedMenuItem,
    hasDirectInputChild,
    isSkipNode,
    isOverlayNoise,
    findGoogleAppsHost,
    findUpsellHost,
    isDisclaimerNode,
    isLocationNode,
    hashInt,
    hashText,
    hashStr,
    fastTextSig,
    getShortText,
    getCleanLabel,
    topLevelNodes,
    inspectRow,
    readHrefAttr
  });
})();
