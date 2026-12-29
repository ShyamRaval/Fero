/* Fero Service Worker — Offline-First App Shell + Share Target */
const SW_VERSION = '1.3.0';
const SW_REV = 2;
const CACHE_NAME = `fero-shell-v${SW_VERSION}-r${SW_REV}`;

const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './css/tokens.css',
  './css/app.css',
  './css/components.css',
  './css/devtools.css',
  './js/main.js',
  './js/utils.js',
  './js/names.js',
  './js/lan-radar.js',
  './js/updater.js',
  './js/logger.js',
  './js/storage.js',
  './js/zip.js',
  './js/qr.js',
  './js/codec.js',
  './js/transport.js',
  './js/protocol.js',
  './js/peers.js',
  './js/ui/icons.js',
  './js/ui/explorer.js',
  './js/ui/preview.js',
  './js/ui/connect.js',
  './js/ui/transfers.js',
  './js/ui/devtools.js',
];

const SHARE_DB_NAME = 'fero-share-inbox';
const SHARE_STORE = 'pending';

function openShareDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE)) {
        db.createObjectStore(SHARE_STORE, { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function storeSharedPayload(formData) {
  const files = formData.getAll('files').filter((f) => f && typeof f === 'object' && 'size' in f && f.size >= 0);
  const title = formData.get('title') || '';
  const text = formData.get('text') || '';
  const url = formData.get('url') || '';

  const db = await openShareDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(SHARE_STORE, 'readwrite');
    const store = tx.objectStore(SHARE_STORE);
    for (const file of files) {
      store.add({
        kind: 'file',
        name: file.name || `shared-${Date.now()}`,
        type: file.type || 'application/octet-stream',
        lastModified: file.lastModified || Date.now(),
        blob: file,
        receivedAt: Date.now(),
      });
    }
    if (files.length === 0 && (title || text || url)) {
      const content = [title, text, url].filter(Boolean).join('\n');
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
      store.add({
        kind: 'file',
        name: `shared-note-${Date.now()}.txt`,
        type: 'text/plain',
        lastModified: Date.now(),
        blob,
        receivedAt: Date.now(),
      });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Cache each asset individually so one unexpected hiccup logs instead of aborting silently
      const results = await Promise.allSettled(
        APP_SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' })))
      );
      const failures = results.filter((r) => r.status === 'rejected');
      if (failures.length > 0 && failures.length === results.length) {
        throw new Error('Failed to precache app shell');
      }
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('fero-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Handle OS Share Target POST (Android / Chrome desktop PWA)
  if (request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(
      (async () => {
        try {
          const formData = await request.formData();
          await storeSharedPayload(formData);
        } catch (err) {
          // Swallow so user still lands cleanly in app
          console.error('[SW] share-target error:', err);
        }
        return Response.redirect('./?shared=1', 303);
      })()
    );
    return;
  }

  // Never intercept or cache LAN Hub signaling / SSE endpoints
  if (url.pathname.includes('/__fero/')) {
    return;
  }

  // Only handle same-origin GET requests
  if (request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  // Navigation requests: network-first with cached fallback (works offline immediately)
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cached = (await caches.match('./index.html')) || (await caches.match('./'));
        try {
          const fresh = await fetch(request);
          const cc = fresh?.headers?.get('cache-control') || '';
          if (fresh && fresh.ok && !cc.includes('no-store')) {
            const cache = await caches.open(CACHE_NAME);
            cache.put('./index.html', fresh.clone());
          }
          return fresh || cached;
        } catch {
          return cached || Response.error();
        }
      })()
    );
    return;
  }

  // Static assets: stale-while-revalidate for speed + offline resilience
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request, { ignoreSearch: true });
      const networkPromise = fetch(request, { cache: 'no-cache' })
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            cache.put(request, res.clone());
          }
          return res;
        })
        .catch(() => null);

      return cached || (await networkPromise) || Response.error();
    })()
  );
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'GET_INFO') {
    const info = { version: SW_VERSION, cacheName: CACHE_NAME, assetCount: APP_SHELL.length };
    if (port) port.postMessage(info);
    else if (event.source) event.source.postMessage({ type: 'SW_INFO', ...info });
    return;
  }

  if (data.type === 'CLEAR_CACHES') {
    event.waitUntil(
      caches.keys().then(async (keys) => {
        await Promise.all(keys.map((k) => caches.delete(k)));
        if (port) port.postMessage({ ok: true, cleared: keys.length });
      })
    );
  }
});
