/* Brokly service worker: push notifications + an offline page. Nothing else.
 *
 * It never caches HTML, RSC payloads, /api, auth, Supabase data or JS chunks. The previous versions did, and that is
 * what left iPhones on an old build or on the wrong page (docs/pwa-recovery.md). Do not add page or asset caching here.
 *
 * Always served from /sw.js with no-store. It must not contain a build id: it only needs to change when its own code does.
 * Phones that still have an older registration (/sw.js?v=<old build>) fetch this same file and are repaired by `activate`.
 */
const OFFLINE_CACHE = 'brokly-offline-v3';
const OFFLINE_URL = '/offline.html';
const OFFLINE_MARK = 'brokly-offline-page';
const NAV_TIMEOUT_MS = 25000;

const FALLBACK_HTML =
  '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Brokly</title><body style="margin:0;background:#0f1115;color:#e7e9ee;font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center">' +
  '<div data-page="brokly-offline-page"><h1 style="font-size:20px">مفيش اتصال بالإنترنت</h1>' +
  '<button onclick="location.reload()" style="min-height:44px;padding:0 24px;border:0;border-radius:12px;background:#84cc16;font-weight:800">إعادة المحاولة</button></div>' +
  '<script>addEventListener("online",function(){location.reload()})</script></body></html>';

function htmlResponse(html) {
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Stored as a brand-new Response: iOS refuses a page answered with a *redirected* response, and the marker check stops a
// login page (or any other redirect target) from being saved as the offline page.
async function storeOfflinePage() {
  const res = await fetch(OFFLINE_URL, { cache: 'reload', credentials: 'omit' });
  const html = res.ok ? await res.text() : '';
  if (!html.includes(OFFLINE_MARK)) return;
  const cache = await caches.open(OFFLINE_CACHE);
  await cache.put(OFFLINE_URL, htmlResponse(html));
}

async function offlinePage() {
  try {
    const cache = await caches.open(OFFLINE_CACHE);
    const hit = await cache.match(OFFLINE_URL);
    if (hit?.ok) {
      const html = await hit.text();
      if (html.includes(OFFLINE_MARK)) return htmlResponse(html);
    }
  } catch {
    /* storage unavailable: use the built-in page */
  }
  return htmlResponse(FALLBACK_HTML);
}

self.addEventListener('install', (event) => {
  // The offline page is a nice-to-have: failing to store it must never stop this worker from replacing a broken one.
  event.waitUntil(storeOfflinePage().catch(() => {}));
  self.skipWaiting();
});

/** Pages from the current app answer this ping (see bootScript.ts); pages from the old, cached app do not. */
function isCurrentPage(client) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 1500);
    channel.port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
    client.postMessage({ type: 'BROKLY_PING' }, [channel.port2]);
  });
}

async function reloadOldPages() {
  const windows = await self.clients.matchAll({ type: 'window' });
  await Promise.all(
    windows.map(async (client) => {
      if (await isCurrentPage(client)) return;
      try {
        await client.navigate(client.url);
      } catch {
        /* the page is closing, or the browser refused: its own version check takes over */
      }
    })
  );
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      let oldCaches = [];
      try {
        oldCaches = (await caches.keys()).filter((key) => key !== OFFLINE_CACHE && /^brokly-(offline-v[0-9]+|.+-(shell|static|runtime))$/.test(key));
        await Promise.all(oldCaches.map((key) => caches.delete(key)));
      } catch {
        /* storage unavailable */
      }
      await self.clients.claim();
      // Runs once per phone: the next activation finds no old caches. Deliberately not awaited, because a reload has to
      // wait for this activation to finish.
      if (oldCaches.some((key) => !key.startsWith('brokly-offline-'))) void reloadOldPages();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'BROKLY_VERSION') event.ports[0]?.postMessage(OFFLINE_CACHE);
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  // Only full page loads, and only to answer with the offline page when the network fails.
  if (event.request.mode !== 'navigate') return;
  event.respondWith(
    (async () => {
      let timer;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('navigation timeout')), NAV_TIMEOUT_MS);
        });
        return await Promise.race([fetch(event.request), timeout]);
      } catch {
        return offlinePage();
      } finally {
        clearTimeout(timer);
      }
    })()
  );
});

self.addEventListener('push', (event) => {
  if (!(self.Notification || {}).permission) {
    try {
      if (Notification.permission !== 'granted') return;
    } catch {
      return;
    }
  }
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: 'Brokly', body: event.data ? event.data.text() : '' };
  }
  const title = payload.title || 'Brokly';
  const options = {
    body: payload.body || '',
    icon: payload.icon || '/icons/icon-192-v2.png',
    badge: '/icons/icon-192-v2.png',
    data: { url: payload.url || '/' },
    vibrate: [100, 50, 100],
    tag: payload.tag || '',
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

/** Ask an open page to move to `path` itself, so it can protect unsaved input. False when the page does not answer. */
function askPageToOpen(client, path) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 1500);
    channel.port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
    client.postMessage({ type: 'BROKLY_OPEN', path }, [channel.port2]);
  });
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Same-origin paths only, whatever the payload says.
  let path = '/';
  try {
    const url = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin);
    if (url.origin === self.location.origin) path = url.pathname + url.search + url.hash;
  } catch {
    /* keep '/' */
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const client = windows.find((c) => c.visibilityState === 'visible') || windows[0];
      if (!client) {
        // The marker tells the app this is a notification launch, so it does not restore the last page over it.
        await self.clients.openWindow(path === '/' ? '/?from=notification' : path);
        return;
      }
      const focused = (await client.focus().catch(() => null)) || client;
      // '/' is the default when a notification has no page of its own: just bring the app forward, as before.
      if (path === '/') return;
      if (await askPageToOpen(focused, path)) return;
      await focused.navigate(path).catch(() => self.clients.openWindow(path));
    })()
  );
});
