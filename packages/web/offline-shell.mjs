// Vite substitutes the immutable asset list and the empty HTML shell after bundling.
const assets = __CRM_ASSETS__.map(path => new URL(path, self.registration.scope).href);
const shell = __CRM_HTML__;
const namespace = 'crm-shell:' + self.registration.scope + ':';
const cacheName = namespace + __CRM_VERSION__;

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(assets);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(namespace) && key !== cacheName).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function loadNavigation(request) {
  const cachedShell = () => new Response(shell, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetch(request, { signal: controller.signal });
    return [502, 503, 504].includes(response.status) ? cachedShell() : response;
  } catch {
    return cachedShell();
  } finally {
    clearTimeout(timeout);
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  const url = new URL(request.url);
  const root = new URL(self.registration.scope);
  if (url.origin !== root.origin) return;
  if (assets.includes(url.href)) {
    event.respondWith((async () => {
      // Only exact same-origin build assets enter this cache. Module and CSS
      // requests on reload may carry Origin, unlike the install-time requests.
      const cached = await (await caches.open(cacheName)).match(request, { ignoreVary: true });
      return cached || fetch(request);
    })());
    return;
  }
  if (request.mode !== 'navigate' || (url.pathname !== root.pathname && url.pathname !== root.pathname + 'index.html')) return;
  event.respondWith(loadNavigation(request));
});
