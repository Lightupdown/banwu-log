// >>> 页面/sw.js — Service Worker（应用外壳缓存 + 离线兜底） <<<
//
// 策略：
//   - 只接管同源 GET；POST/PUT/DELETE 一律放行（记录入队由 js/offline.js 负责）
//   - /api/* 永不缓存：学生档案、成绩这类数据绝不能吃缓存
//   - 其余同源 GET 走「网络优先，失败回退缓存」：在线时永远拿到最新代码，
//     离线时靠缓存把页面撑起来
//
// 注意：Service Worker 需要安全上下文（HTTPS 或 localhost）。
// 走校园局域网明文 HTTP 时它不会注册 —— 这是浏览器的硬规定，不是 bug。
// 那种情况下页面本身不会离线可用，但 js/offline.js 的离线队列照常工作。
//
// 改了 页面/ 下的静态文件后，把 VERSION 加一，否则手机可能还吃旧缓存。
const VERSION = 'v18';
const CACHE = `banwu-${VERSION}`;

// 应用外壳：离线时要能把整个 app 撑起来
const SHELL = [
  '/',
  '/index.html',
  '/login.html',
  '/manifest.json',
  '/css/app.css',
  '/js/core.js',
  '/js/today.js',
  '/js/record.js',
  '/js/settings.js',
  '/js/traces.js',
  '/js/students.js',
  '/js/daily.js',
  '/js/offline.js',
  '/js/init.js',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 逐个 add：单个文件 404 不该让整个 SW 装不上
    await Promise.allSettled(SHELL.map((p) => cache.add(new Request(p, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // 清掉旧版本缓存
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('banwu-') && n !== CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;   // 跨源不接管
  if (url.pathname.startsWith('/api/')) return;      // 接口永远走网络

  event.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const resp = await fetch(req);
    // 关键：不能缓存被重定向过的响应。
    // 设了 ACCESS_TOKEN 时，未登录请求 /index.html 会被 302 到登录页，而 fetch 默认跟随重定向，
    // 拿回来的是「登录页的 HTML + 200」。若照常 cache.put(req, ...)，登录页就会被存到
    // /index.html 这个键上，之后已登录状态下离线打开 App 会看到登录页。
    if (resp && resp.ok && !resp.redirected) cache.put(req, resp.clone()).catch(() => {});
    return resp;
  } catch {
    const cached = await cache.match(req);
    if (cached) return cached;
    if (req.mode === 'navigate') {
      const shell = await cache.match('/index.html');
      if (shell) return shell;
    }
    return new Response('离线，且此资源没有缓存', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}
