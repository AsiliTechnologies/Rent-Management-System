'use strict';

// Service worker for the Rent System app. It keeps the app shell and the last
// viewed pages, so the app opens and reads without a network connection.
const VERSION = 'rent-system-v3';
const SHELL_CACHE = VERSION + '-shell';
const PAGE_CACHE = VERSION + '-pages';
const MAX_PAGES = 12;

const SHELL_ASSETS = [
  '/offline.html',
  '/css/app.css',
  '/js/theme.js',
  '/js/app.js',
  '/js/tour.js',
  '/icons.svg',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(function (cache) { return cache.addAll(SHELL_ASSETS); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.filter(function (key) {
          return key !== SHELL_CACHE && key !== PAGE_CACHE;
        }).map(function (key) { return caches.delete(key); }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

function isStaticAsset(url) {
  return url.pathname.indexOf('/css/') === 0 ||
    url.pathname.indexOf('/js/') === 0 ||
    url.pathname.indexOf('/icons/') === 0 ||
    url.pathname === '/icons.svg' ||
    url.pathname === '/favicon.svg' ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname === '/offline.html';
}

// Static files: use the network first, then the cached copy when offline.
async function handleStatic(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = (await cache.match(request)) || (await cache.match(request, { ignoreSearch: true }));
    if (cached) return cached;
    return new Response('', { status: 503, statusText: 'Offline' });
  }
}

function isAuthPath(pathname) {
  return pathname === '/login' || pathname === '/setup' || pathname === '/logout';
}

// Keep only the most recent pages, so the saved copy stays small.
async function savePage(cache, request, response) {
  await cache.delete(request);
  await cache.put(request, response);
  const keys = await cache.keys();
  const extra = keys.slice(0, Math.max(0, keys.length - MAX_PAGES));
  await Promise.all(extra.map(function (key) { return cache.delete(key); }));
}

// Pages: load fresh data first and keep a copy of each page the user views.
// When offline, show the saved copy, or the offline page if there is none.
async function handleNavigation(request) {
  const pageCache = await caches.open(PAGE_CACHE);
  const url = new URL(request.url);
  try {
    const response = await fetch(request);
    const responseUrl = response ? new URL(response.url) : null;
    // A redirect to sign-in or setup means the session has ended. Drop saved
    // pages so private records do not stay readable offline.
    if (responseUrl && isAuthPath(responseUrl.pathname)) {
      await clearPageCache();
      return response;
    }
    const isHtml = response && (response.headers.get('content-type') || '').indexOf('text/html') === 0;
    if (response && response.ok && response.type === 'basic' && isHtml && !isAuthPath(url.pathname)) {
      await savePage(pageCache, request, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await pageCache.match(request);
    if (cached) return cached;
    const shell = await caches.open(SHELL_CACHE);
    const offlinePage = await shell.match('/offline.html');
    if (offlinePage) return offlinePage;
    return new Response('You are offline. Connect to the internet and try again.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function clearPageCache() {
  const cache = await caches.open(PAGE_CACHE);
  const keys = await cache.keys();
  await Promise.all(keys.map(function (key) { return cache.delete(key); }));
}

self.addEventListener('fetch', function (event) {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Only GET requests are cached. After sign-in or sign-out, remove saved
  // pages so the next person on this device cannot read them offline.
  if (request.method !== 'GET') {
    if (request.method === 'POST' && isAuthPath(url.pathname)) {
      event.waitUntil(clearPageCache());
    }
    return;
  }
  if (url.pathname === '/healthz') return;

  if (isStaticAsset(url)) {
    event.respondWith(handleStatic(request));
    return;
  }
  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
  }
});
