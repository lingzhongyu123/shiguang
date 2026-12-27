/* 拾光 PWA 离线外壳 Service Worker：仅缓存静态壳与已访问风景图，绝不缓存 /api/* 隐私响应。 */
const SHELL_CACHE = "shiguang-shell-v1";
const SCENERY_CACHE = "shiguang-scenery-v1";
const CORE_ASSETS = [
  "/",
  "/manifest.webmanifest",
  "/icon192.png",
  "/icon512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== SCENERY_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // API 永远直连网络，绝不写入 Service Worker 缓存（隐私数据由受鉴权控制的 IndexedDB 管理）
  if (url.pathname.startsWith("/api/")) return;

  // 页面导航：网络优先，离线回退缓存外壳
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put("/", copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match("/") || caches.match("/index.html"))
    );
    return;
  }

  // 风景图：缓存优先 + 后台懒缓存（离线仍可显示看过的山川风景）
  if (url.pathname.startsWith("/scenery/")) {
    event.respondWith(
      caches.open(SCENERY_CACHE).then((cache) =>
        cache.match(req).then((hit) => {
          if (hit) return hit;
          return fetch(req).then((res) => {
            if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
            return res;
          });
        })
      )
    );
    return;
  }

  // 静态资源（CSS/JS/图标）：Stale-While-Revalidate
  if (/\.(css|js|png|webmanifest|svg|webp)$/i.test(url.pathname)) {
    event.respondWith(
      caches.open(SHELL_CACHE).then((cache) =>
        cache.match(req).then((cached) => {
          const live = fetch(req)
            .then((res) => {
              if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
              return res;
            })
            .catch(() => cached);
          return cached || live;
        })
      )
    );
  }
});
