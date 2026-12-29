/**
 * The recovery script, inlined in <head> by the root layout. It is plain browser code in a string on purpose: it must
 * work when the React bundles are missing, stale or stuck, so it cannot be part of them. See docs/pwa-recovery.md.
 *
 * It owns: service worker registration, the version check, chunk / hydration recovery, the repair screen, diagnostics.
 * React talks to it through `window.__brokly` (typed in ./broklyRuntime.ts).
 *
 * Storage it writes (never tokens, names, phones or lead data):
 *  - brokly:auto-reloads  timestamps of automatic reloads, the loop guard
 *  - brokly:diag          the last 20 recovery events
 *  - brokly:launched      (sessionStorage) set once per launch
 */
const SOURCE = String.raw`(function () {
  if (window.__brokly) return;
  var BUILD = '__BUILD__';
  var PROD = __PROD__;
  var OFFLINE_CACHE = 'brokly-offline-v3';
  var WINDOW_MS = 10 * 60 * 1000;
  var MAX_AUTO_RELOADS = 4;
  var HYDRATION_MS = 12000;
  var CHECK_TIMEOUT_MS = 8000;
  var CHECK_EVERY_MS = 20000;
  // Taken before the app wraps window.fetch, so these calls never carry the session.
  var rawFetch = window.fetch.bind(window);
  var hydrated = false;
  var reloading = false;
  var pending = false;

  function read(store, key) { try { return window[store].getItem(key); } catch (e) { return null; } }
  function write(store, key, value) {
    try { window[store].setItem(key, value); return window[store].getItem(key) === value; } catch (e) { return false; }
  }
  function list(key) {
    try { var v = JSON.parse(read('localStorage', key) || read('sessionStorage', key) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function save(key, value) { var s = JSON.stringify(value); return write('localStorage', key, s) || write('sessionStorage', key, s); }
  function within(promise, ms) {
    return Promise.race([
      Promise.resolve(promise).catch(function () {}),
      new Promise(function (r) { setTimeout(r, ms); })
    ]);
  }
  function standalone() {
    try { return navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches; } catch (e) { return false; }
  }
  function arabic() { return read('localStorage', 'brokly:lang') === 'ar'; }

  // ---- diagnostics -------------------------------------------------------------------------------------------------
  function route() {
    return location.pathname.split('/').map(function (s) { return s === '' || /^[a-z][a-z-]{0,39}$/.test(s) ? s : ':id'; }).join('/').slice(0, 120);
  }
  function swState() {
    try {
      if (!('serviceWorker' in navigator)) return 'unsupported';
      var c = navigator.serviceWorker.controller;
      return c ? c.state + (c.scriptURL.indexOf('?v=') > -1 ? '-old-url' : '') : 'none';
    } catch (e) { return 'unknown'; }
  }
  function iosVersion() {
    var m = /(?:iPhone )?OS (\d+)[_.](\d+)/.exec(navigator.userAgent);
    return /iphone|ipad|ipod/i.test(navigator.userAgent) && m ? m[1] + '.' + m[2] : '';
  }
  function log(type, action) {
    var entry = { t: Date.now(), build: BUILD, type: type, action: action, route: route(), sw: swState(), ios: iosVersion(), standalone: standalone(), online: navigator.onLine !== false };
    var all = list('brokly:diag');
    all.push(entry);
    save('brokly:diag', all.slice(-20));
    if (!PROD) return;
    try {
      rawFetch('/api/client-log', { method: 'POST', keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) }).catch(function () {});
    } catch (e) {}
  }

  // ---- loop guard --------------------------------------------------------------------------------------------------
  // One automatic reload per reason in 10 minutes, and never more than MAX_AUTO_RELOADS in total. If the guard cannot be
  // stored, no automatic reload happens at all.
  function allowReload(reason) {
    var now = Date.now();
    var recent = list('brokly:auto-reloads').filter(function (x) { return x && now - x.t < WINDOW_MS && x.t <= now; });
    if (recent.length >= MAX_AUTO_RELOADS) return false;
    for (var i = 0; i < recent.length; i++) if (recent[i].r === reason) return false;
    recent.push({ r: reason, t: now });
    return save('brokly:auto-reloads', recent);
  }

  // ---- unsaved input -----------------------------------------------------------------------------------------------
  var first = new WeakMap();
  var touched = [];
  function field(el) {
    if (!el || !el.tagName) return false;
    var tag = el.tagName;
    if (el.isContentEditable || tag === 'TEXTAREA') return true;
    if (tag === 'SELECT') return !!(el.closest && el.closest('form,[role="dialog"]'));
    if (tag !== 'INPUT') return false;
    if (/^(search|checkbox|radio|button|submit|range|hidden)$/.test(el.type)) return false;
    return !/search|بحث|ابحث/i.test((el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || ''));
  }
  function valueOf(el) { return el.isContentEditable ? el.textContent || '' : String(el.value || ''); }
  document.addEventListener('focusin', function (e) { if (field(e.target) && !first.has(e.target)) first.set(e.target, valueOf(e.target)); }, true);
  document.addEventListener('input', function (e) {
    if (!field(e.target)) return;
    if (!first.has(e.target)) first.set(e.target, '');
    if (touched.indexOf(e.target) < 0) touched.push(e.target);
  }, true);
  function isBusy() {
    touched = touched.filter(function (el) { return el.isConnected; });
    for (var i = 0; i < touched.length; i++) {
      var v = valueOf(touched[i]);
      if (v !== '' && v !== first.get(touched[i])) return true;
    }
    var a = document.activeElement;
    if (a && a !== document.body && (a.tagName === 'INPUT' || field(a)) && valueOf(a) !== '') return true;
    var open = document.querySelectorAll('[role="dialog"]');
    for (var j = 0; j < open.length; j++) {
      if (open[j].getClientRects().length && getComputedStyle(open[j]).visibility !== 'hidden') return true;
    }
    return false;
  }

  // ---- cache / worker ----------------------------------------------------------------------------------------------
  function clearCaches() {
    if (!('caches' in window)) return Promise.resolve();
    return caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== OFFLINE_CACHE && /^brokly-(offline-v[0-9]+|.+-(shell|static|runtime))$/.test(k); }).map(function (k) { return caches.delete(k); }));
    });
  }
  // Updated, never unregistered: unregistering can drop the push subscription.
  function updateWorker() {
    if (!('serviceWorker' in navigator)) return Promise.resolve();
    return navigator.serviceWorker.getRegistration('/').then(function (reg) { return reg && reg.update(); });
  }
  function refreshAndReload() {
    if (reloading) return;
    reloading = true;
    Promise.all([within(clearCaches(), 3000), within(updateWorker(), 3000)]).then(function () {
      location.reload();
      // iOS can ignore a reload while it is switching apps: allow another attempt.
      setTimeout(function () { reloading = false; }, 10000);
    });
  }

  // ---- UI (no app CSS, no React) -------------------------------------------------------------------------------------
  function button(text, primary, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.style.cssText = 'min-height:44px;padding:0 18px;border-radius:12px;font:inherit;font-weight:800;font-size:14px;cursor:pointer;' +
      (primary ? 'border:0;background:#84cc16;color:#09090b' : 'border:1px solid rgba(255,255,255,.18);background:transparent;color:#e7e9ee');
    b.addEventListener('click', onClick);
    return b;
  }
  function remove(id) { var el = document.getElementById(id); if (el) el.parentNode.removeChild(el); }
  function mount(el) { (document.body || document.documentElement).appendChild(el); }

  function banner(kind, text, actionText, onAction) {
    if (!document.body) return;
    var old = document.getElementById('brokly-banner');
    if (old && old.getAttribute('data-kind') === kind) return;
    remove('brokly-banner');
    var box = document.createElement('div');
    box.id = 'brokly-banner';
    box.setAttribute('role', 'status');
    box.setAttribute('data-kind', kind);
    box.dir = arabic() ? 'rtl' : 'ltr';
    box.style.cssText = 'position:fixed;z-index:2147483000;left:12px;right:12px;bottom:calc(80px + env(safe-area-inset-bottom));max-width:460px;margin:0 auto;display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:12px 14px;border-radius:16px;background:#181b22;color:#e7e9ee;border:1px solid rgba(255,255,255,.14);box-shadow:0 18px 50px -20px rgba(0,0,0,.7);font:600 14px/1.5 system-ui,-apple-system,sans-serif';
    var label = document.createElement('span');
    label.style.cssText = 'flex:1 1 160px';
    label.textContent = text;
    box.appendChild(label);
    box.appendChild(button(actionText, true, function () { remove('brokly-banner'); onAction(); }));
    box.appendChild(button(arabic() ? 'بعدين' : 'Later', false, function () { remove('brokly-banner'); }));
    mount(box);
  }
  function updateBanner() {
    banner('update', arabic() ? 'فيه نسخة جديدة من Brokly' : 'A new version of Brokly is ready', arabic() ? 'حدّث الآن' : 'Update now', refreshAndReload);
  }
  function repairBanner() {
    banner('repair', arabic() ? 'جزء من التطبيق ما اتحمّلش' : 'Part of the app did not load', arabic() ? 'إصلاح التطبيق' : 'Repair app', repair);
  }

  function screen() {
    if (document.getElementById('brokly-repair')) return;
    remove('brokly-banner');
    var wrap = document.createElement('div');
    wrap.id = 'brokly-repair';
    wrap.setAttribute('role', 'alertdialog');
    wrap.setAttribute('aria-label', 'إصلاح التطبيق');
    wrap.dir = 'rtl';
    wrap.lang = 'ar';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;justify-content:center;padding:24px;background:#0f1115;color:#e7e9ee;font-family:system-ui,-apple-system,sans-serif;text-align:center';
    var card = document.createElement('div');
    card.style.cssText = 'max-width:360px;display:flex;flex-direction:column;gap:12px';
    var h = document.createElement('h1');
    h.style.cssText = 'margin:0;font-size:20px;font-weight:800';
    h.textContent = 'التطبيق ما فتحش زي المفروض';
    var p = document.createElement('p');
    p.style.cssText = 'margin:0 0 8px;font-size:14px;line-height:1.8;color:#a1a6b3';
    p.textContent = 'اضغط على الزرار وهنحمّل آخر نسخة. مش هتحتاج تمسح التطبيق ولا تسجّل دخول من جديد.';
    var fix = button('إصلاح التطبيق', true, function () { fix.disabled = true; fix.textContent = 'بنصلّح…'; repair(); });
    var out = button('تسجيل الخروج', false, function () {
      if (out.getAttribute('data-sure')) return signOut();
      out.setAttribute('data-sure', '1');
      out.textContent = 'اضغط تاني لتأكيد تسجيل الخروج';
    });
    out.style.border = '0';
    out.style.color = '#8a8f9c';
    out.style.fontWeight = '600';
    var v = document.createElement('small');
    v.style.cssText = 'color:#6b7080;font-size:11px;direction:ltr';
    v.textContent = BUILD;
    [h, p, fix, out, v].forEach(function (x) { card.appendChild(x); });
    wrap.appendChild(card);
    mount(wrap);
  }

  // ---- actions -----------------------------------------------------------------------------------------------------
  function repair() { log('manual-repair', 'reload'); refreshAndReload(); }

  function signOut() {
    log('manual-sign-out', 'sign-out');
    api.leaving = true;
    try {
      ['localStorage', 'sessionStorage'].forEach(function (s) {
        Object.keys(window[s]).forEach(function (k) {
          if (/^(sb-|sb_|brokly_session_id$|brokly:lastRoute)/.test(k)) window[s].removeItem(k);
        });
      });
    } catch (e) {}
    try {
      document.cookie.split(';').forEach(function (c) {
        var n = c.split('=')[0].trim();
        if (n.indexOf('sb-') !== 0) return;
        ['SameSite=Lax', 'SameSite=Lax; Secure; Partitioned', 'SameSite=None; Secure; Partitioned'].forEach(function (a) {
          document.cookie = n + '=; Max-Age=0; Path=/; ' + a;
        });
      });
    } catch (e) {}
    location.replace('/sign-up-login?signedout=1');
  }

  function fetchLiveBuild() {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, CHECK_TIMEOUT_MS);
    return rawFetch('/api/version', { cache: 'no-store', credentials: 'omit', signal: ctl.signal })
      .then(function (r) { if (!r.ok) throw new Error('version ' + r.status); return r.json(); })
      .then(function (d) { clearTimeout(timer); return String((d && d.build) || ''); }, function (e) { clearTimeout(timer); throw e; });
  }

  /** Something is broken on this page. Reload once with clean caches, otherwise offer the repair button. */
  function recover(type) {
    if (!PROD || reloading || pending) return;
    pending = true;
    (function attempt() {
      // Wait for the server to answer first: with no network a reload cannot help and would only use up the guard.
      fetchLiveBuild().then(function () {
        pending = false;
        if (type === 'hydration-timeout' && hydrated) return;
        if (hydrated && isBusy()) { log(type, 'banner'); return repairBanner(); }
        if (allowReload('recover:' + BUILD)) { log(type, 'reload'); return refreshAndReload(); }
        log(type, hydrated ? 'banner' : 'screen');
        if (hydrated) repairBanner(); else screen();
      }, function () { setTimeout(attempt, 5000); });
    })();
  }

  var lastCheck = 0;
  function checkVersion() {
    if (!PROD || reloading || document.visibilityState !== 'visible' || navigator.onLine === false) return Promise.resolve();
    var now = Date.now();
    if (now - lastCheck < CHECK_EVERY_MS && now >= lastCheck) return Promise.resolve();
    lastCheck = now;
    return fetchLiveBuild().then(function (live) {
      if (!live || live === BUILD || reloading) return;
      within(updateWorker(), 3000);
      if (!isBusy() && allowReload('update:' + live)) { log('version-mismatch', 'reload'); return refreshAndReload(); }
      log('version-mismatch', 'banner');
      updateBanner();
    }).catch(function () { lastCheck = 0; });
  }

  // ---- wiring ------------------------------------------------------------------------------------------------------
  function isChunkError(e) {
    var s = String((e && e.name) || '') + ' ' + String((e && e.message) || e || '');
    return /ChunkLoadError|Loading (CSS )?chunk|dynamically imported module|Importing a module script failed/i.test(s);
  }
  window.addEventListener('error', function (e) {
    var el = e.target;
    if (el && el.tagName) {
      var url = el.tagName === 'SCRIPT' ? el.src : el.tagName === 'LINK' && el.rel === 'stylesheet' ? el.href : '';
      if (url && url.indexOf('/_next/static/') > -1) recover('chunk-load');
      return;
    }
    if (isChunkError(e.error || e.message)) recover('chunk-load');
  }, true);
  window.addEventListener('unhandledrejection', function (e) { if (isChunkError(e.reason)) recover('chunk-load'); });

  // Counts only time spent visible and online. Gaps (iOS suspends timers in the background) are capped at one step.
  var waited = 0;
  var lastTick = Date.now();
  var watchdog = setInterval(function () {
    var now = Date.now();
    var step = Math.min(Math.max(now - lastTick, 0), 1500);
    lastTick = now;
    if (hydrated) return clearInterval(watchdog);
    if (document.visibilityState !== 'visible' || navigator.onLine === false) return;
    waited += step;
    if (waited < HYDRATION_MS) return;
    clearInterval(watchdog);
    recover('hydration-timeout');
  }, 1000);

  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') checkVersion(); });
  window.addEventListener('pageshow', function () { checkVersion(); });
  window.addEventListener('online', function () { checkVersion(); });
  setInterval(checkVersion, 10 * 60 * 1000);

  var cold = read('sessionStorage', 'brokly:launched') !== '1';
  write('sessionStorage', 'brokly:launched', '1');

  var api = window.__brokly = {
    build: BUILD,
    // A fresh launch from the Home Screen icon: exactly start_url, not a link, notification or reload.
    coldStart: cold && standalone() && location.pathname === '/' && !location.search && !location.hash,
    navigate: null,
    // Set by every sign-out: from then on nothing about this user may be saved again (pages save on exit).
    leaving: false,
    markHydrated: function () { hydrated = true; remove('brokly-repair'); try { sessionStorage.removeItem('brokly:offline-reloads'); } catch (e) {} },
    isBusy: isBusy,
    isChunkError: isChunkError,
    recover: recover,
    repair: repair,
    signOut: signOut,
    checkVersion: checkVersion,
    log: log,
    swState: swState,
    diagnostics: function () { return list('brokly:diag'); }
  };

  if (PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      var d = e.data || {};
      var port = e.ports && e.ports[0];
      if (d.type === 'BROKLY_PING') { if (port) port.postMessage(BUILD); return; }
      if (d.type !== 'BROKLY_OPEN' || typeof d.path !== 'string' || !/^\/(?!\/)/.test(d.path)) return;
      if (port) port.postMessage('ok');
      var go = function () { if (hydrated && api.navigate) api.navigate(d.path); else location.assign(d.path); };
      if (isBusy()) banner('open', arabic() ? 'فيه إشعار جديد' : 'You opened a notification', arabic() ? 'افتحه' : 'Open it', go);
      else go();
    });
    if (navigator.serviceWorker.startMessages) navigator.serviceWorker.startMessages();
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(function () {});
  }
})();`;

export function bootScript(build: string, production: boolean): string {
  // The id is a git SHA / timestamp; anything else is stripped so it can never break out of the string.
  return SOURCE.replace("'__BUILD__'", JSON.stringify(build.replace(/[^\w.-]/g, ''))).replace(
    '__PROD__',
    String(production)
  );
}
