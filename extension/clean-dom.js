(function () {
  "use strict";
  const GL = globalThis.__glClean;
  if (!GL) return;

  const {
    isRawUi,
    state,
    navSigCache,
    ALWAYS_HIDE_NAV_TAGS,
    HEADER_SEL,
    MENU_PANEL_SEL,
    DISCLAIMER_SEL,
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
    isSubmenuBoundary,
    isSkipNode,
    isLocationNode,
    findGoogleAppsHost,
    observeTextRoot,
    fastTextSig,
    getShortText,
    getCleanLabel,
    walkDescendants
  } = GL;

  // Per-element caches private to DOM cleaners
  const headerSigCache = new WeakMap();
  const disclaimerSigCache = new WeakMap();
  const menuSigCache = new WeakMap();

  const UPSELL_TAGS = new Set(["UPSELL-BUTTON", "G1-DYNAMIC-UPSELL-BUTTON", "M10N-BUTTON", "REFERRAL-BUTTON"]);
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
  const MENU_ITEM_SEL = '[role="menuitem"], .mat-mdc-menu-item, a[mat-menu-item], button[mat-menu-item], gem-menu-item';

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

  const ICON_NONE = 0, ICON_HIDE = 1, ICON_PROTECT = 2;

  // Navigation item inspection (zero querySelectorAll on hot path)
  function inspectRowIcons(row) {
    let stateCode = ICON_NONE;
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
        if (PROTECT_ICONS.has(norm)) { stateCode = ICON_PROTECT; return true; }
        if (HIDE_ICONS.has(norm)) stateCode = ICON_HIDE;
      }
      const txt = getShortText(ic, 40);
      if (txt) {
        const normTxt = txt.toLowerCase();
        if (PROTECT_ICONS.has(normTxt)) { stateCode = ICON_PROTECT; return true; }
        if (HIDE_ICONS.has(normTxt)) stateCode = ICON_HIDE;
      }
      return false;
    });
    return stateCode;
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
    if (!state.cachedOverlay || !state.cachedOverlay.isConnected) {
      state.cachedOverlay = document.querySelector(".cdk-overlay-container");
    }
    const overlay = state.cachedOverlay;
    if (overlay) observeTextRoot(overlay);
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

  GL.findEnclosingNavHost = findEnclosingNavHost;
  GL.walkNav = walkNav;
  GL.cleanSettingsMenus = cleanSettingsMenus;
  GL.cleanDisclaimer = cleanDisclaimer;
  GL.cleanHeader = cleanHeader;
})();
