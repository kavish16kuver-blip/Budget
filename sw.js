const CACHE_NAME = 'vitiledger-shell-v6';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './crypto.js',
  './biometric.js',
  './storage.js',
  './ai.js',
  './analytics.js',
  './transactions.js',
  './scanner.js',
  './supabase.js',
  './app.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  // Precache each file independently: if one path 404s (e.g. an icon
  // that was never added to the repo), that alone used to fail the
  // WHOLE install (cache.addAll is all-or-nothing), which meant this
  // service worker could never take over and the cache could never
  // refresh - exactly the kind of bug that makes a CSS/JS update look
  // like it "did nothing". Now a single bad resource is skipped and
  // logged instead of blocking everything else.
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        APP_SHELL.map((url) =>
          cache.add(url).catch((err) => {
            console.warn('[sw] skipped precaching', url, err);
          })
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Never cache Turso, Supabase, or Gemini API network requests
  if (
    url.hostname.includes('turso.io') ||
    url.hostname.includes('supabase.co') ||
    url.hostname.includes('googleapis.com')
  ) {
    return;
  }

  // Network-first for HTML navigation so app updates load quickly when online
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', clone));
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Stale-while-revalidate for local app shell & CDN assets: answer
  // immediately from cache if we have it (fast, works offline), but
  // always also fetch a fresh copy in the background and update the
  // cache for next time. A pure cache-first strategy here could keep
  // serving the SAME cached styles.css/app.js forever even after a
  // new version is deployed; this way a stale entry self-heals after
  // at most one extra reload instead of staying stuck indefinitely.
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(event.request).then((cached) => {
        const network = fetch(event.request)
          .then((response) => {
            if (response && response.status === 200) {
              cache.put(event.request, response.clone());
            }
            return response;
          })
          .catch(() => cached);
        return cached || network;
      })
    )
  );
});
