/* 離線快取：程式檔「先網路後快取」（更新馬上生效），封面、字型「先快取」。GitHub API 不快取。 */
const VER = 'ms-v10';
const IMG = 'ms-img';    // 封面快取不跟著版本號清掉
const FONT = 'ms-font';  // Google Fonts 品牌字（「漫畫櫃」三個字），離線時標題才不會變一般字體
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const KEEP = [VER, IMG, FONT];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(VER).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('message', (e) => { if (e.data === 'ver' && e.ports[0]) e.ports[0].postMessage(VER); });   // 頁面問版本，決定要不要提示更新
// 先找快取，沒有才抓網路並存起來
const cacheFirst = (name, req) => caches.open(name).then(async (c) => {
  const hit = await c.match(req);
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok || r.type === 'opaque') c.put(req, r.clone());
  return r;
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.hostname === 'api.github.com' || u.hostname === 'api.bgm.tv') return;
  if (/\/covers\//.test(u.pathname) || u.hostname === 'lain.bgm.tv') { e.respondWith(cacheFirst(IMG, e.request)); return; }
  if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') { e.respondWith(cacheFirst(FONT, e.request)); return; }
  if (u.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) caches.open(VER).then((c) => c.put(e.request, r.clone()));
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
