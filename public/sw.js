/*
 * BeanScanner.ca service worker.
 *
 * The build writes sw-manifest.json (version + every emitted file, including
 * ORT WASM, ONNX models, reference catalog and icons). Install precaches the
 * whole app so the first successful load is the last time the network is
 * needed. Navigations are network-first with a cached index.html fallback;
 * everything else same-origin is cache-first. Only caches owned by BeanScanner.ca
 * are ever touched.
 */
'use strict';

const PREFIX = 'beanscanner-';
const FALLBACK_VERSION = 'dev';
const BUILD_VERSION = '__BEANSCANNER_SW_VERSION__';
const ACTIVE_VERSION = BUILD_VERSION.startsWith('__') ? FALLBACK_VERSION : BUILD_VERSION;
const FALLBACK_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './lib/ort/ort.all.min.mjs'
];

function shellCacheName(version) {
  return `${PREFIX}${version}-shell`;
}

function runtimeCacheName(version) {
  return `${PREFIX}${version}-runtime`;
}

async function loadManifest() {
  try {
    const url = new URL('./sw-manifest.json', self.registration.scope);
    const res = await fetch(url.href, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !Array.isArray(data.files) || !data.files.length) return null;
    return data;
  } catch (_) {
    return null;
  }
}

function toUrl(entry) {
  return new URL(entry, self.registration.scope).href;
}

function isTier2Asset(entry) {
  return (
    entry.includes('models/refs/') ||
    entry.includes('models/pill-refs.bin') ||
    entry.includes('pill_yolo_nms_fp32.onnx')
  );
}

async function precacheBatch(cache, entries, failures) {
  const batchSize = 8;
  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = entries.slice(i, i + batchSize);
    await Promise.all(batch.map(async (entry) => {
      const url = toUrl(entry);
      try {
        const existing = await cache.match(url, { ignoreVary: true });
        if (existing) return;
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (!response || !response.ok) {
          failures.push(`${entry}: HTTP ${response ? response.status : 'error'}`);
          return;
        }
        await cache.put(url, response);
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        if (err && err.name === 'QuotaExceededError') {
          console.warn('[BeanScanner SW] storage quota exceeded while caching', entry);
        }
        failures.push(`${entry}: ${msg}`);
      }
    }));
  }
}

async function precache() {
  const manifest = await loadManifest();
  const version = (manifest && manifest.version) || ACTIVE_VERSION;
  const files = manifest ? manifest.files : FALLBACK_SHELL;
  const cache = await caches.open(shellCacheName(version));
  const failures = [];

  // Tier 1 (core): app shell, JS/CSS, ORT runtime, primary detector, manifests, catalog JSON, icons.
  // Tier 2 (secondary): FP32 fallback model and reference thumbnails.
  const tier1 = files.filter((entry) => !isTier2Asset(entry));
  const tier2 = files.filter((entry) => isTier2Asset(entry));

  await precacheBatch(cache, tier1, failures);
  await precacheBatch(cache, tier2, failures);

  if (failures.length) {
    const critical = failures.some((f) => f.startsWith('./index.html') || f.includes('sw.js'));
    console.warn('[BeanScanner SW] precache issues:', failures);
    if (critical) throw new Error('BeanScanner.ca precache failed for core files');
  }
  return { version, total: files.length, failed: failures.length };
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      await precache();
      // Auto-activate only on first install with no controlled windows; updates wait for user confirmation.
      const existingClients = await self.clients.matchAll({ type: 'window' });
      if (existingClients.length === 0) {
        await self.skipWaiting();
      }
    } catch (err) {
      console.error('[BeanScanner SW] install failed', err);
      throw err;
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keepShell = shellCacheName(ACTIVE_VERSION);
    const keepRuntime = runtimeCacheName(ACTIVE_VERSION);
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(PREFIX) && key !== keepShell && key !== keepRuntime)
        .map((key) => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data.type === 'PRECACHE_ALL' || data.type === 'CACHE_STATUS') {
    const reply = (message) => {
      const port = event.ports && event.ports[0];
      if (port) port.postMessage(message);
      else if (event.source) event.source.postMessage(message);
    };
    event.waitUntil((async () => {
      try {
        if (data.type === 'PRECACHE_ALL') {
          await precache();
        }
        const manifest = await loadManifest();
        const files = manifest ? manifest.files : FALLBACK_SHELL;
        const version = (manifest && manifest.version) || ACTIVE_VERSION;
        const cache = await caches.open(shellCacheName(version));
        let cached = 0;
        for (const entry of files) {
          if (await cache.match(toUrl(entry), { ignoreVary: true })) cached += 1;
        }
        reply({
          type: data.type === 'PRECACHE_ALL' ? 'PRECACHE_DONE' : 'CACHE_STATUS_RESULT',
          version,
          cached,
          total: files.length,
          complete: cached === files.length
        });
      } catch (err) {
        reply({
          type: data.type === 'PRECACHE_ALL' ? 'PRECACHE_DONE' : 'CACHE_STATUS_RESULT',
          version: ACTIVE_VERSION,
          cached: 0,
          total: 0,
          complete: false,
          error: err && err.message ? err.message : String(err)
        });
      }
    })());
  }
});

async function putIn(cacheName, request, response) {
  if (!response || !response.ok) return;
  try {
    const cache = await caches.open(cacheName);
    await cache.put(request, response.clone());
  } catch (_) { /* storage full / opaque response */ }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // The manifest is tiny and only needed for update checks – keep it fresh.
  if (url.pathname.endsWith('/sw-manifest.json')) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(request);
        await putIn(runtimeCacheName(ACTIVE_VERSION), request, fresh);
        return fresh;
      } catch (_) {
        const cached =
          (await caches.match(toUrl('./index.html'), { ignoreSearch: true, ignoreVary: true })) ||
          (await caches.match(toUrl('./'), { ignoreSearch: true, ignoreVary: true }));
        if (cached) return cached;
        return new Response(
          '<!doctype html><meta charset="utf-8"><title>BeanScanner.ca offline</title><p>BeanScanner.ca is offline and its app shell has not been cached yet. Reconnect once to finish setup.</p>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
    })());
    return;
  }

  event.respondWith((async () => {
    // ignoreVary matters: hashed ES modules are requested with crossorigin,
    // and some static servers answer with Vary: Origin. The cached copy is
    // byte-identical for this origin, so Vary must not hide it offline.
    const cached = await caches.match(request, { ignoreSearch: false, ignoreVary: true });
    if (cached) return cached;
    const cachedNoQuery = await caches.match(request, { ignoreSearch: true, ignoreVary: true });
    if (cachedNoQuery) return cachedNoQuery;
    try {
      const fresh = await fetch(request);
      await putIn(runtimeCacheName(ACTIVE_VERSION), request, fresh);
      return fresh;
    } catch (err) {
      return new Response('Offline and not cached', { status: 504, statusText: 'Offline' });
    }
  })());
});
