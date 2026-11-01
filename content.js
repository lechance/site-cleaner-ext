(() => {
  function deleteAllIndexedDB() {
    return new Promise((resolve) => {
      const req = indexedDB.webkitGetDatabaseNames
        ? indexedDB.webkitGetDatabaseNames()
        : null;

      if (req) {
        req.onsuccess = () => {
          const names = req.result;
          const results = [];
          for (const name of names) {
            results.push(new Promise((res) => {
              const del = indexedDB.deleteDatabase(name);
              del.onsuccess = () => res();
              del.onerror = () => res();
              del.onblocked = () => res();
            }));
          }
          Promise.all(results).then(resolve);
        };
        req.onerror = () => resolve();
      } else {
        resolve();
      }
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'clearTabData') {
      const types = message.types || {};
      const cleanup = [];

      if (types.localStorage) {
        cleanup.push(Promise.resolve().then(() => { localStorage.clear(); }));
      }
      if (types.sessionStorage) {
        cleanup.push(Promise.resolve().then(() => { sessionStorage.clear(); }));
      }
      if (types.indexedDB) {
        cleanup.push(deleteAllIndexedDB());
      }
      if (types.cacheStorage) {
        cleanup.push((async () => {
          const keys = await caches.keys();
          for (const key of keys) {
            await caches.delete(key);
          }
        })());
      }

      Promise.allSettled(cleanup).then(() => sendResponse({ success: true }));
      return true;
    }
    if (message.type === 'themeChanged') {
      injectTheme(effectiveTheme(message.theme || 'system'));
    }
  });

  const OS_DARK_MQ = window.matchMedia('(prefers-color-scheme: dark)');
  const DARK_THRESHOLD = 0.35;
  const LIGHT_BG = '#d6d5d2';
  const DARK_INVERT = 'filter:invert(1)hue-rotate(180deg)!important';
  const MEDIA = 'img,video,canvas,iframe,picture,embed,object';
  const NOT_MEDIA = ':not(img):not(video):not(canvas):not(iframe):not(picture):not(embed):not(object)';
  const MEDIA_REINVERT =
    `${MEDIA},svg:not([role="img"]),[style*="background-image"],[role="img"]{${DARK_INVERT}}` +
    `[style*="background-image"] ${NOT_MEDIA},[role="img"] ${NOT_MEDIA}{${DARK_INVERT}}`;
  // Regions whose original background is dark are re-inverted so they stay dark
  // instead of flipping to white. The doubled attribute boosts specificity so the
  // `filter:none` reset beats the media/text re-invert rules inside the region.
  const KEEP_DARK_CSS =
    `[data-zzkit-keep-dark]{${DARK_INVERT}}` +
    `[data-zzkit-keep-dark][data-zzkit-keep-dark] *{filter:none!important}` +
    // Form controls inside a preserved dark region should keep a dark UA scheme
    // (the global FORM_CSS forces light for the inverted page).
    `[data-zzkit-keep-dark] input,[data-zzkit-keep-dark] textarea,` +
    `[data-zzkit-keep-dark] select,[data-zzkit-keep-dark] button{color-scheme:dark!important}`;
  // Force UA form widgets/scrollbars to the light scheme so the page invert turns
  // them dark, keeping input text readable.
  const FORM_CSS = 'input,textarea,select,button{color-scheme:light!important}';
  const SHADOW_DARK_CSS =
    MEDIA_REINVERT +
    KEEP_DARK_CSS +
    // If the shadow host itself is a preserved dark region, its shadow content
    // is already restored by the host's re-invert — cancel all extra filters.
    `:host([data-zzkit-keep-dark]) *{filter:none!important}` +
    FORM_CSS;
  const EXCLUDED = 'img,video,canvas,iframe,picture,embed,object,svg,input,textarea,select,button,html,body';
  const MAX_REGION_MARKS = 500;
  const MAX_SCAN_ELEMENTS = 6000;
  const MIN_REGION_AREA = 1200; // px² — skip tiny chips/buttons
  const SCAN_DEBOUNCE = 400;
  const MIN_SCAN_INTERVAL = 1500;
  const RECHECK_DEBOUNCE = 500;

  let invertStyle = null;
  let bgStyle = null;
  let themeToken = 0;
  let darkEnabled = false;
  let bootFilterApplied = false;
  let regionObserver = null;
  let scanTimer = null;
  let recheckTimer = null;
  let lastScan = 0;
  let shadowInjections = []; // { root, style }

  function makeStyle(css) {
    const s = document.createElement('style');
    s.textContent = css;
    return s;
  }

  function appendStyle(s) {
    (document.head || document.documentElement).appendChild(s);
  }

  function removeStyles() {
    if (invertStyle) { invertStyle.remove(); invertStyle = null; }
    if (bgStyle) { bgStyle.remove(); bgStyle = null; }
    removeShadowStyles();
  }

  // Dark CSS lives in two <style> elements so the background override can be
  // removed (synchronously, no paint) to read the page's real background color.
  // getComputedStyle().backgroundColor is unaffected by the filter property, so
  // the invert can stay applied during the measurement.
  function applyDarkFilter() {
    removeStyles();
    invertStyle = makeStyle(`html{${DARK_INVERT}}` + MEDIA_REINVERT + KEEP_DARK_CSS + FORM_CSS);
    bgStyle = makeStyle(`html{background:${LIGHT_BG}!important}body{background:${LIGHT_BG}!important}`);
    appendStyle(invertStyle);
    appendStyle(bgStyle);
    injectShadowStyles();
    scheduleRegionScan();
  }

  function applyLightFilter() {
    removeStyles();
    invertStyle = makeStyle('html{color-scheme:light}');
    appendStyle(invertStyle);
  }

  function injectTheme(theme) {
    const keepBoot = bootFilterApplied && theme === 'dark';
    bootFilterApplied = false;
    if (!keepBoot) removeStyles();
    themeToken++;
    if (theme === 'system') {
      darkEnabled = false;
      clearRegionMarks();
      stopRegionObserver();
      delete document.documentElement.dataset.theme;
      document.documentElement.style.colorScheme = '';
      return;
    }
    darkEnabled = theme === 'dark';
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    if (theme === 'light') {
      clearRegionMarks();
      stopRegionObserver();
      applyLightFilter();
      return;
    }
    // Dark mode: keep the region scanner running so theme flips are re-detected.
    startRegionObserver();
    // OS light: apply immediately at document_start (avoids a white flash), then
    // back off at ready if the page turns out natively dark.
    if (!OS_DARK_MQ.matches) applyDarkFilter();
    // OS dark: the page may already be dark (native or OS-following) — measure
    // first and only apply the invert if the page is actually light.
    scheduleThemeMeasurement();
  }

  function whenReady(cb) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', cb, { once: true });
    } else if (document.readyState === 'interactive') {
      // DCL already fired — the page's own background may not be applied yet.
      // Wait for load so the measurement reads real (non-transparent) colors.
      window.addEventListener('load', cb, { once: true });
    } else {
      // Already complete — let the current style recalc settle before measuring.
      requestAnimationFrame(() => requestAnimationFrame(cb));
    }
  }

  function scheduleThemeMeasurement() {
    const token = themeToken;
    const check = () => evaluate(token);
    whenReady(check);
    // Re-check once the page is fully loaded: a measurement that ran too early
    // (before the page's background applied) reads transparent and can wrongly
    // classify an already-dark page as light; late-theming SPAs fix up here too.
    if (document.readyState !== 'complete') {
      window.addEventListener('load', check, { once: true });
    }
  }

  function evaluate(token) {
    if (token !== undefined && token !== themeToken) return;
    if (!darkEnabled) return;
    const looks = pageLooksDark();
    if (looks === 'dark') {
      // Site already renders dark — leave it alone (data-theme/color-scheme stay).
      // Only tear down once; the observer keeps running so a later light theme
      // flip is re-detected.
      if (invertStyle) {
        removeStyles();
        clearRegionMarks();
      }
    } else if (looks === 'light' && !invertStyle) {
      // OS-dark branch: page is light, invert now.
      applyDarkFilter();
    } else if (invertStyle) {
      scheduleRegionScan();
    }
    // 'light' with invertStyle present, or 'unknown' — keep the current state.
  }

  // Returns 'dark' | 'light' | 'unknown'. 'unknown' means the page is still
  // fully transparent, so we keep the current filter and decide at load instead
  // of dropping the invert prematurely (which caused a white flash on SPAs).
  function pageLooksDark() {
    const root = document.documentElement;
    const savedScheme = root.style.colorScheme;
    const hadBgStyle = !!bgStyle;
    if (hadBgStyle) bgStyle.remove(); // drop our override so we read the page's real color
    try {
      const samples = sampleBackgrounds();
      if (samples.length) {
        let dark = 0;
        for (const bg of samples) {
          if (luminance(bg) < DARK_THRESHOLD) dark++;
        }
        // Majority vote so a dark overlay/modal doesn't misclassify a light page.
        return dark * 2 >= samples.length ? 'dark' : 'light';
      }

      // Nothing opaque — fall back to the page's own color-scheme. 'dark' is an
      // explicit native-dark signal; 'light dark' is ambiguous (the page may
      // still render light regardless of the OS), so defer to the load re-check.
      root.style.colorScheme = ''; // clear OUR override so we read the page's own
      const scheme = getComputedStyle(root).colorScheme;
      if (scheme === 'dark') return 'dark';
      if (scheme === 'light') return 'light';
      if (document.readyState === 'complete') {
        return OS_DARK_MQ.matches ? 'dark' : 'light';
      }
      return 'unknown';
    } finally {
      root.style.colorScheme = savedScheme;
      if (hadBgStyle) appendStyle(bgStyle);
    }
  }

  // Sample the painted background at several viewport points and walk up to the
  // first opaque ancestor. This catches backgrounds painted on a nested SPA
  // container (e.g. OneDrive) instead of only body/html.
  function sampleBackgrounds() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (!w || !h) return [];
    const points = [
      [0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75],
    ];
    const out = [];
    for (const [fx, fy] of points) {
      const el = document.elementFromPoint(
        Math.floor(w * fx),
        Math.floor(h * fy)
      );
      let node = el;
      let bg = null;
      while (node && !bg) {
        bg = opaqueBg(node);
        node = node.parentElement;
      }
      if (bg) out.push(bg);
    }
    return out;
  }

  function opaqueBg(el) {
    if (!el) return null;
    const bg = parseColor(getComputedStyle(el).backgroundColor);
    return bg && bg.a >= 0.5 ? bg : null;
  }

  function parseColor(css) {
    if (!css || css === 'transparent') return null;
    const m = css.match(/^rgba?\((.+)\)$/);
    if (!m) return null;
    const p = m[1].match(/[\d.]+/g);
    if (!p || p.length < 3) return null;
    const r = parseFloat(p[0]);
    const g = parseFloat(p[1]);
    const b = parseFloat(p[2]);
    if ([r, g, b].some(Number.isNaN)) return null;
    return { r, g, b, a: p.length > 3 ? parseFloat(p[3]) : 1 };
  }

  // WCAG relative luminance — the page is "already dark" when it falls below the threshold.
  function luminance({ r, g, b }) {
    const lin = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  // ---- Dark-region preservation -------------------------------------------
  // Mark the outermost elements whose own background is already dark so they
  // keep their original look (dark stays dark) instead of inverting to white.

  function scheduleRegionScan() {
    if (!darkEnabled || !invertStyle) return;
    clearTimeout(scanTimer);
    // Debounce bursts, and never scan more than once per MIN_SCAN_INTERVAL —
    // dynamic pages mutate constantly and a full scan reads computed styles.
    const delay = Math.max(SCAN_DEBOUNCE, MIN_SCAN_INTERVAL - (Date.now() - lastScan));
    scanTimer = setTimeout(() => {
      scanTimer = null;
      lastScan = Date.now();
      const run = () => scanDarkRegions();
      if (window.requestIdleCallback) {
        requestIdleCallback(run, { timeout: 1000 });
      } else {
        run();
      }
    }, delay);
  }

  function scanDarkRegions() {
    if (!darkEnabled || !invertStyle) return;
    // Collect roots once: inject their styles, clear old marks, then scan both
    // the document and every open shadow root.
    const roots = injectShadowStyles();
    clearMarksIn(document);
    for (const root of roots) clearMarksIn(root);
    scanRoot(document.body);
    for (const root of roots) scanRoot(root);
  }

  function scanRoot(root) {
    if (!root || !root.querySelectorAll) return;
    let marks = 0;
    let seen = 0;
    const els = root.querySelectorAll('*');
    for (const el of els) {
      if (marks >= MAX_REGION_MARKS || seen >= MAX_SCAN_ELEMENTS) break;
      seen++;
      if (el.hasAttribute('data-zzkit-keep-dark')) continue;
      if (el.closest('[data-zzkit-keep-dark]')) continue; // inside an already-kept region
      if (el.matches(EXCLUDED)) continue;
      const bg = opaqueBg(el);
      if (!bg || luminance(bg) >= DARK_THRESHOLD) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height < MIN_REGION_AREA) continue;
      el.setAttribute('data-zzkit-keep-dark', '');
      marks++;
    }
  }

  function clearRegionMarks() {
    clearMarksIn(document);
    const roots = [];
    collectShadowRoots(document.documentElement, roots);
    for (const root of roots) clearMarksIn(root);
  }

  function clearMarksIn(root) {
    if (!root || !root.querySelectorAll) return;
    for (const el of root.querySelectorAll('[data-zzkit-keep-dark]')) {
      el.removeAttribute('data-zzkit-keep-dark');
    }
  }

  // ---- Shadow DOM ----------------------------------------------------------
  // The html invert reaches shadow content, but stylesheet re-invert rules do
  // not cross shadow boundaries — inject the re-invert/keep-dark CSS into each
  // open shadow root.

  function collectShadowRoots(node, out) {
    if (!node || !node.children) return;
    for (const el of node.children) {
      if (el.shadowRoot) {
        out.push(el.shadowRoot);
        collectShadowRoots(el.shadowRoot, out);
      }
      collectShadowRoots(el, out);
    }
  }

  function injectShadowStyles() {
    const roots = [];
    collectShadowRoots(document.documentElement, roots);
    for (const root of roots) {
      if (root.__zzkitDarkStyle) continue;
      const style = makeStyle(SHADOW_DARK_CSS);
      root.appendChild(style);
      root.__zzkitDarkStyle = style;
      shadowInjections.push({ root, style });
    }
    return roots;
  }

  function removeShadowStyles() {
    for (const { root, style } of shadowInjections) {
      style.remove();
      if (root.__zzkitDarkStyle === style) delete root.__zzkitDarkStyle;
    }
    shadowInjections = [];
  }

  // ---- Theme-change observer ----------------------------------------------
  // Re-evaluate when the site flips theme or mounts content late. We observe
  // html class (not our own data-theme/style writes) and the body subtree.

  let bodyObserved = false;
  let bodyObserverPending = false;

  function startRegionObserver() {
    if (!regionObserver) {
      regionObserver = new MutationObserver(() => scheduleRecheck());
      if (document.documentElement) {
        regionObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class'],
        });
      }
    }
    if (document.body) {
      if (!bodyObserved) {
        regionObserver.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode'],
        });
        bodyObserved = true;
      }
    } else if (!bodyObserverPending) {
      // The config read can resolve before <body> exists (document_start).
      bodyObserverPending = true;
      document.addEventListener('DOMContentLoaded', () => {
        bodyObserverPending = false;
        if (darkEnabled) startRegionObserver();
      }, { once: true });
    }
  }

  function stopRegionObserver() {
    if (regionObserver) {
      regionObserver.disconnect();
      regionObserver = null;
    }
    bodyObserved = false;
  }

  function scheduleRecheck() {
    clearTimeout(recheckTimer);
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      evaluate();
    }, RECHECK_DEBOUNCE);
  }

  // Re-decide when the OS theme flips: a page that follows the OS re-renders, so
  // back off (un-invert) or apply accordingly.
  OS_DARK_MQ.addEventListener('change', () => {
    if (darkEnabled) {
      requestAnimationFrame(() => requestAnimationFrame(() => injectTheme('dark')));
    }
  });

  function effectiveTheme(configTheme) {
    if (configTheme === 'dark') return 'dark';
    if (configTheme === 'light') return 'light';
    if (configTheme === 'off') return 'system';
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  // Apply dark filter synchronously at document_start to prevent white flash on
  // refresh. Chrome can paint during the async config read below, so the filter
  // must be in place before any yield. We always assume dark mode is on; if it
  // turns out to be off, removeStyles() cleans up immediately after config read.
  applyDarkFilter();
  bootFilterApplied = true;

  (async () => {
    try {
      const data = await chrome.storage.sync.get('config');
      const config = data.config || {};
      if (!config.darkMode) {
        removeStyles(); // Light mode — remove the synchronous dark filter
      } else {
        injectTheme('dark'); // bootFilterApplied → skips removeStyles(); measurement decides next
      }
    } catch {
      // Storage unavailable (e.g. extension reloaded mid-page): keep the boot
      // filter rather than flashing white; the next storage event will correct it.
    }
  })();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.config) {
      const newVal = changes.config.newValue || {};
      injectTheme(newVal.darkMode ? 'dark' : 'light');
    }
  });
})();
