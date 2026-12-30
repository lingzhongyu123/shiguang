/* 拾光 PWA 离线外壳 Service Worker：仅缓存静态壳与已访问风景图，绝不缓存 /api/* 隐私响应。 */
const SHELL_CACHE = "shiguang-shell-v4";
const SCENERY_CACHE = "shiguang-scenery-v1";
const CORE_ASSETS = [
  "/manifest.webmanifest",
  "/icon192.png",
  "/icon512.png"
];

// 只在所有版本化脚本和样式可离线读取后才替换入口。失败时保留上一份可用页面。
async function cacheShell(response) {
  if (!response.ok) throw new Error("无法缓存入口");
  const html = await response.clone().text();
  const assets = [...html.matchAll(/(?:href|src)="(\/[\w.-]+\.(?:js|css)(?:\?v=[\w.-]+)?)"/g)].map(m => m[1]);
  if (!assets.some(p => p.startsWith("/app.js")) || !assets.some(p => p.startsWith("/offline.js"))) {
    throw new Error("入口缺少必要资源");
  }
  const cache = await caches.open(SHELL_CACHE);
  const missing = [];
  for (const url of new Set([...CORE_ASSETS, ...assets])) {
    if (!await cache.match(url)) missing.push(url);
  }
  if (missing.length) await cache.addAll(missing);
  await cache.put("/", response);
}

self.addEventListener("install", (event) => {
  event.waitUntil(fetch("/", {cache:"reload"}).then(cacheShell).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith("shiguang-shell-") && k !== SHELL_CACHE)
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
    const live = fetch(req);
    event.waitUntil(live.then(res => res.ok && cacheShell(res.clone())).catch(() => {}));
    event.respondWith(live.then(res => {
      if (!res.ok) throw new Error("入口暂不可用");
      return res;
    }).catch(() => caches.open(SHELL_CACHE).then(cache => cache.match("/"))));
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
