const CACHE_NAME = 'vitiledger-shell-v1';

// Core local application shell (relative paths work on both root domains and GitHub Pages subpaths)
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './crypto.js',
  './biometric.js',
  './storage.js',
  './ai.js',
  './analytics.js',
  './transactions.js',
  './scanner.js',
  './supabase.js',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

// External CDN assets loaded in index.html (cached dynamically on first fetch)
const CDN_HOSTS = new Set([
  'cdn.tailwindcss.com',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com'
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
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
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never cache Supabase REST/Auth/Realtime API calls or Gemini API requests
  if (
    url.hostname.endsWith('supabase.co') ||
    url.hostname.includes('googleapis.com') && url.pathname.includes('/v1')
  ) {
    return;
  }

  // Same-origin app shell: Network-first for HTML/JS/CSS so GitHub Pages updates apply immediately,
  // falling back cleanly to cache when offline.
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached || caches.match('./index.html')))
    );
    return;
  }

  // CDN libraries & fonts: Stale-while-revalidate for fast offline startup
  if (CDN_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkFetch = fetch(request)
          .then((response) => {
            if (response && (response.ok || response.type === 'opaque')) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
  }
});
