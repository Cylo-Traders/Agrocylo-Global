// Cache Storage is shared by every app/feature on this origin, so activation
// only ever deletes caches this app owns (Issue #1475).
const CACHE_PREFIX = "agrocylo-sw-";
const CACHE_NAME = `${CACHE_PREFIX}v3`;
// Pre-prefix names this app used before (e.g. "agrocylo-v2").
const LEGACY_CACHE_PATTERN = /^agrocylo-v\d+$/;

function isObsoleteAppCache(name) {
  if (name === CACHE_NAME) return false;
  return name.startsWith(CACHE_PREFIX) || LEGACY_CACHE_PATTERN.test(name);
}

const OFFLINE_URL = "/offline";
const PRECACHE_URLS = [
  "/",
  OFFLINE_URL,
  "/favicon.svg",
  "/icon-192x192.svg",
  "/icon-512x512.svg",
];

async function precacheResources(cacheName, urls) {
  const cache = await caches.open(cacheName);
  const results = await Promise.allSettled(urls.map((url) => cache.add(url)));
  const failed = results.filter((result) => result.status === "rejected").length;
  if (failed > 0) {
    console.warn(`SW: ${failed} precache resource(s) unavailable`);
  }
}

function normalizeNotificationTarget(value) {
  if (typeof value !== "string" || value.trim() === "") return "/";
  try {
    const target = new URL(value, self.location.origin);
    return target.origin === self.location.origin
      ? `${target.pathname}${target.search}${target.hash}`
      : "/";
  } catch {
    return "/";
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    precacheResources(CACHE_NAME, PRECACHE_URLS)
      .catch(() => {
        // Precache failure is non-fatal — app still works online.
        // Offline fallback may not be available on first install.
        console.warn("SW: precache skipped some resources");
      }),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter(isObsoleteAppCache)
          .map((name) => caches.delete(name)),
      );
    }),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request).catch(() => {
        // Network failed — try to serve the cached offline page.
        // caches.open() or cache.match() may themselves reject (e.g. storage
        // quota exceeded, private-browsing restrictions). We also guard the
        // case where cache.match() resolves to `undefined` (cache miss), which
        // is NOT a rejection and therefore cannot be caught with .catch().
        return caches
          .open(CACHE_NAME)
          .then((cache) => cache.match(OFFLINE_URL))
          .then((cached) => {
            if (cached instanceof Response) {
              return cached;
            }
            // Cache miss or evicted entry — return a minimal readable fallback.
            return new Response(
              '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Offline</title></head>' +
                "<body><h1>You are offline</h1><p>Please check your connection and try again.</p></body></html>",
              {
                status: 503,
                headers: { "Content-Type": "text/html; charset=utf-8" },
              },
            );
          })
          .catch(() => {
            // Cache open/read itself failed — return the same minimal fallback.
            return new Response(
              '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Offline</title></head>' +
                "<body><h1>You are offline</h1><p>Please check your connection and try again.</p></body></html>",
              {
                status: 503,
                headers: { "Content-Type": "text/html; charset=utf-8" },
              },
            );
          });
      }),
    );
  }
});

function parsePushPayload(event) {
  if (!event.data) return null;
  try {
    const data = event.data.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data;
  } catch {
    return null;
  }
}

self.addEventListener("push", (event) => {
  const data = parsePushPayload(event) || {};
  const title = typeof data.title === "string" && data.title.trim() ? data.title : "Cylo Global";
  const options = {
    body:
      typeof data.body === "string" && data.body.trim()
        ? data.body
        : "You have a new notification.",
    icon: typeof data.icon === "string" && data.icon.trim() ? data.icon : "/icon-192x192.svg",
    badge: typeof data.badge === "string" && data.badge.trim() ? data.badge : "/favicon.svg",
    data: normalizeNotificationTarget(data.url),
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(normalizeNotificationTarget(event.notification.data)));
});
