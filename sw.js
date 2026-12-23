// Cache-first service worker: everything the app needs ships in this list,
// so once installed it runs with no network at all (airplane mode).
// VERSION is stamped with a content hash by tools/deploy-web.mjs; add new files below.
const VERSION = 'salah-aloft-85a5913c62';
const FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/airports.js',
  'js/methods.js',
  'js/platform.js',
  'js/prayers.js',
  'js/route.js',
  'js/solar.js',
  'js/time.js',
  'data/airports.json',
  'fonts/amiri-arabic-400.woff2',
  'fonts/b612-400.woff2',
  'fonts/b612-700.woff2',
  'fonts/b612mono-400.woff2',
  'fonts/b612mono-700.woff2',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' skips the browser's HTTP cache, so a new version never mixes in old files.
  const fresh = FILES.map((f) => new Request(f, { cache: 'reload' }));
  event.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(fresh)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((hit) => hit ?? fetch(event.request)),
  );
});
