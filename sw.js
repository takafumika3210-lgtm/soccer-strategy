// Service Worker v3: blob: URLや動画Rangeリクエストへの干渉を完全防止
const CACHE_NAME = "soccer-tactical-pwa-v6";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
          return null;
        })
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  let url;
  try {
    url = new URL(event.request.url);
  } catch (_) {
    return;
  }

  // blob: や data: などのローカル動画URLは絶対にインターセプトしない（Safari/モバイル動画ハング防止）
  if (url.protocol !== "http:" && url.protocol !== "https:") return;

  // 外部CDN（MediaPipe等）はブラウザ標準通信に任せる
  if (url.origin !== self.location.origin) return;

  // 動画・音声の Range リクエストは絶対にインターセプトしない（WebKit Bug回避）
  if (event.request.headers.has("range")) return;
  if (event.request.destination === "video" || event.request.destination === "audio") return;

  event.respondWith(
    fetch(event.request, { cache: "no-cache" })
      .then((response) => {
        if (response && response.status === 200) {
          const cloned = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, cloned));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
