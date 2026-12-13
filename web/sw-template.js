// The service worker. vite.config.ts writes it to dist/sw.js with the build's version and files.
//
// - It adds Cross-Origin-Opener-Policy and Cross-Origin-Embedder-Policy to what it serves, which makes the pages
//   cross-origin isolated, as WebAssembly threads need, on a host that cannot send headers (GitHub Pages).
// - Pages come from the network first and from the cache offline; the app's files, the runtime (wasm/<hash>/) with
//   them, from the cache first: all of them are cached when it installs, so the app works offline from then on. The
//   models are not its business: the app keeps them itself.
// - The version before it stays cached, so that a tab still running that version can load the files it has yet to
//   (another language, the speech worker) until it reloads; the server has only the new ones.

const VERSION = '__VERSION__';
const BASE = '__BASE__';
const PRECACHE = __PRECACHE__;
const PREFIX = 'irodori-app-';
const CACHE = PREFIX + VERSION;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(PRECACHE.map((path) => new Request(BASE + path, { cache: 'reload' })));
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Cache names come in the order they were made: all but this version and the one before it go.
      const versions = (await caches.keys()).filter((key) => key.startsWith(PREFIX) && key !== CACHE);
      for (const key of versions.slice(0, -1)) await caches.delete(key);
      // Earlier versions kept the runtime apart.
      await caches.delete('irodori-runtime');
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'skip-waiting') self.skipWaiting();
});

/** The response with the isolation headers; a redirect or an opaque response as it is. */
function isolated(response) {
  if (!response || response.status === 0 || response.type === 'opaqueredirect') return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** A page's cache key: its folder, as the precache lists it. */
function pageKey(url) {
  const path = url.pathname.replace(/index\.html$/, '');
  return url.origin + (path.endsWith('/') ? path : path + '/');
}

async function page(event) {
  const url = new URL(event.request.url);
  try {
    const response = (await event.preloadResponse) || (await fetch(event.request));
    if (response.ok && response.type === 'basic') {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE).then((cache) => cache.put(pageKey(url), copy)));
    }
    return isolated(response);
  } catch (error) {
    const cache = await caches.open(CACHE);
    const cached = (await cache.match(pageKey(url))) || (await cache.match(url.origin + BASE));
    if (cached) return isolated(cached);
    throw error;
  }
}

/** This version's copy, else the version before's (a file of its own that an older tab asks for), else the network. */
async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = (await cache.match(request)) || (await caches.match(request));
  if (cached) return isolated(cached);
  const response = await fetch(request);
  if (response.ok && response.type === 'basic' && !request.url.endsWith('.map')) await cache.put(request, response.clone());
  return isolated(response);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return;
  if (request.mode === 'navigate') event.respondWith(page(event));
  else if (!request.headers.has('range')) event.respondWith(cacheFirst(request));
});
