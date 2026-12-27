// The service worker (D15, R6): keeps a copy of the app so it opens with the
// network off, and waits to be told before switching to a new version.
// `npm run build` copies this file to dist/sw.js and fills in BUILD_ID and
// PRECACHE (tools/service-worker.mjs). `npm run dev` doesn't use it.
const BUILD_ID = '__BUILD_ID__';
/** @type {any} the list of files, filled in at build time */
const PRECACHE = '__PRECACHE__';

// The checker only knows the page's `self`, not the service worker's, so treat it as any.
/** @type {any} */
const sw = self;

// Pages on the same site share cache storage, so names carry this app's scope.
const PREFIX = `ooda:${sw.registration.scope}:`;
const CACHE = PREFIX + BUILD_ID;
const SCOPE = sw.registration.scope;
const INDEX = new URL('index.html', SCOPE).href;
// Files kept the first time they're fetched rather than at install (the example
// flight, tools/service-worker.mjs).
const ON_USE = ['examples/'].map((p) => new URL(p, SCOPE).href);

const HASHED_ASSET = /^\.\/assets\/.+-[A-Za-z0-9_-]{8,}\.(js|css)$/;
const PRECACHE_WORKERS = 6;
const PRECACHE_RETRIES = 2;

async function fetchPrecacheItem(cache, path) {
  // Content-hashed Vite bundles never change at the same path; reuse an existing offline copy if present.
  const request = new Request(path, { cache: 'reload' });
  if (HASHED_ASSET.test(path)) {
    const existing = await caches.match(request);
    if (existing && existing.ok) {
      await cache.put(request, existing.clone());
      return;
    }
  }
  // cache: 'reload' skips the browser's HTTP cache, so unhashed files always match this build.
  for (let attempt = 0; attempt <= PRECACHE_RETRIES; attempt += 1) {
    try {
      const response = await fetch(request.clone());
      if (response.ok) {
        await cache.put(request, response);
        return;
      }
      if (response.status < 500 || attempt === PRECACHE_RETRIES) {
        throw new Error(`Precache failed for ${path}: HTTP ${response.status}`);
      }
    } catch (err) {
      if (attempt === PRECACHE_RETRIES) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
}

async function precacheAll(cache, paths) {
  // Fetch in small batches instead of firing ~140 requests at once, avoiding GitHub Pages CDN 503 bursts.
  let next = 0;
  const worker = async () => {
    while (next < paths.length) {
      const index = next;
      next += 1;
      await fetchPrecacheItem(cache, paths[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PRECACHE_WORKERS, paths.length) }, worker));
}

sw.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => precacheAll(cache, PRECACHE)));
});

sw.addEventListener('activate', (event) => {
  const oldCaches = caches
    .keys()
    .then((names) => Promise.all(names.filter((n) => n.startsWith(PREFIX) && n !== CACHE).map((n) => caches.delete(n))));
  event.waitUntil(oldCaches.then(() => sw.clients.claim()));
});

// Sent by the new-version bar's Reload button (src/shell/update-bar.js).
sw.addEventListener('message', (event) => {
  if (event.data?.type === 'skip-waiting') sw.skipWaiting();
});

sw.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Other sites (live weather, maps) always go to the network and are never kept.
  if (url.origin !== self.location.origin) return;
  // Card videos stream in pieces (range requests); leave them to the browser.
  if (request.headers.has('range') || request.destination === 'video') return;
  // Opening the app itself gets the kept copy; any other page or file opened
  // directly (a PDF, a checklist) is looked up as itself.
  const page = url.origin + url.pathname;
  const lookup = request.mode === 'navigate' && (page === SCOPE || page === INDEX) ? INDEX : request;
  event.respondWith(
    caches
      .open(CACHE)
      .then((cache) => cache.match(lookup, { ignoreSearch: true }))
      .then((hit) => hit ?? (ON_USE.some((p) => page.startsWith(p)) ? fetchAndKeep(request) : fetch(request))),
  );
});

async function fetchAndKeep(request) {
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(CACHE);
    await cache.put(request, response.clone());
  }
  return response;
}
