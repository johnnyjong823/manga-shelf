/* 漫畫櫃 — 零建置純 JS。
   資料：私人 repo 的 library.json（收藏）＋ prices.json（電腦端搜尋結果，唯讀），透過 GitHub Contents API 讀寫。
   本機 localStorage 先顯示快取，再背景同步；同時改到時以「每部作品的 updated 時間」較新者為準。 */
'use strict';

const DEFAULT_REPO = 'johnnyjong823/manga-shelf-data';
const LS = { token: 'ms.token', repo: 'ms.repo', lib: 'ms.lib', sha: 'ms.sha', dirty: 'ms.dirty', prices: 'ms.prices',
  theme: 'ms.theme', sort: 'ms.sort', seen: 'ms.pricesSeen', view: 'ms.view', filter: 'ms.filter', tip: 'ms.tipSwipe', badge: 'ms.badge', installTip: 'ms.installTip' };
const STATUS = {
  partial: { t: '收集中', badge: '收集中' }, ongoing: { t: '連載追新', badge: '追新' }, done: { t: '已收齊', badge: '✓ 收齊' },
  want: { t: '想買', badge: '' }, rare: { t: '想買・稀少', badge: '稀少' },
};
const FILTERS = [
  ['all', '全部'], ['collecting', '收集中'], ['ordered', '已下單'], ['done', '已收齊'], ['want', '想買'], ['rare', '稀少'], ['watching', '追蹤行情'],
];
const SORTS = { recent: '最近更新', status: '依狀態分段', name: '書名', progress: '完成度', missing: '快收齊', spent: '花費', buy: '購買日' };
const STATUS_ORDER = ['partial', 'ongoing', 'want', 'rare', 'done'];
const STATUS_COLOR = { partial: 'var(--warn)', ongoing: 'var(--blue)', done: 'var(--good)', want: 'var(--ink-3)', rare: 'var(--accent)' };
const EDITIONS = ['一般版', '全彩版', '完全版', '愛藏版', '典藏版'];
const ED_WORD = { 全彩版: '全彩', 完全版: '完全版', 愛藏版: '愛藏', 典藏版: '典藏' };
const SOURCES = { ruten: '露天', yahoo: 'Yahoo', carousell: '旋轉', shopee: '蝦皮', fb_market: 'FB 市集', fb_groups: 'FB 社團', books: '博客來', kingstone: '金石堂', eslite: '誠品', sanmin: '三民', taaze: '讀冊' };
const MIN_PER_ITEM = 2.2;     // 電腦端每一項大約要搜幾分鐘（docs/README.md 實測）
const RUN_LIMIT_MIN = 170;    // 排程上限 3 小時，留點餘裕
const RUN_HOURS = [6, 18];

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 私密模式 */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* */ } },
};

const S = {
  lib: store.get(LS.lib, null), sha: store.get(LS.sha, null), dirty: store.get(LS.dirty, false), rev: 0,
  prices: store.get(LS.prices, null), token: store.get(LS.token, ''), repo: store.get(LS.repo, DEFAULT_REPO),
  tab: 'shelf', q: '', filter: store.get(LS.filter, 'all'), sort: store.get(LS.sort, 'recent'), view: store.get(LS.view, 'grid'), psrc: 'all',
  sync: 'idle', syncMsg: '未連線', msgs: new Set(), scroll: {}, animDone: false,
};
if (!SORTS[S.sort]) S.sort = 'recent';
if (!FILTERS.some(([k]) => k === S.filter)) S.filter = 'all';

/* ------------------------------------------------------------ 小工具 */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => (n == null || n === '' ? '—' : '$' + Number(n).toLocaleString('en-US'));
const nowISO = () => new Date().toISOString();
const isDesktop = () => matchMedia('(min-width:960px)').matches;
const uid = (p = '') => p + Math.random().toString(16).slice(2, 10);
const fmtTime = (iso) => { if (!iso) return '—'; const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const ownedCount = (s) => (s.owned || []).filter((v) => v <= (s.total || 0) || !s.total).length;
const activeWatch = (s) => (s.watch || []).filter((w) => w.on);
const priceOf = (name) => S.prices?.items?.[name] || null;
/* 不收：有出版但自己不打算收的集數（例：死亡筆記本第 13 集是公式書），存在 s.skip。
   不算缺集，收齊的目標＝集數扣掉不收的（goalOf） */
const skipVols = (s) => [...new Set(s.skip || [])].filter((v) => !s.total || v <= s.total).sort((a, b) => a - b);
const goalOf = (s) => Math.max(0, (s.total || 0) - skipVols(s).length);
// 缺：沒有、也還沒下單、也不是「不收」的集數
const missingVols = (s) => { const o = new Set([...(s.owned || []), ...(s.ordered || []), ...(s.skip || [])]); return Array.from({ length: s.total || 0 }, (_, i) => i + 1).filter((v) => !o.has(v)); };
/* 每一本書三種狀態：未收集／已下單（付了錢、還沒到貨）／已收集，集數另外可以標「不收」。
   集數存在 owned、ordered、skip 三個陣列（互不重疊），相關書用 x.owned、x.ordered */
const STATE_T = { none: '未收集', ord: '已下單', own: '已收集', skip: '不收' };
const orderedVols = (s) => { const o = new Set(s.owned || []); return [...new Set(s.ordered || [])].filter((v) => !o.has(v) && (!s.total || v <= s.total)).sort((a, b) => a - b); };
const volState = (s, v) => ((s.owned || []).includes(v) ? 'own' : (s.ordered || []).includes(v) ? 'ord' : (s.skip || []).includes(v) ? 'skip' : 'none');
function setVols(s, a, b, st) {
  const own = new Set(s.owned || []); const ord = new Set(s.ordered || []); const skip = new Set(s.skip || []);
  for (let x = a; x <= b; x++) { own.delete(x); ord.delete(x); skip.delete(x); if (st === 'own') own.add(x); else if (st === 'ord') ord.add(x); else if (st === 'skip') skip.add(x); }
  s.owned = [...own].sort((p, q) => p - q); s.ordered = [...ord].sort((p, q) => p - q);
  if (skip.size) s.skip = [...skip].sort((p, q) => p - q); else delete s.skip;
}
const xState = (x) => (x.owned ? 'own' : x.ordered ? 'ord' : 'none');
const extrasInfo = (s) => { const xs = s.extras || []; return { n: xs.length, own: xs.filter((x) => x.owned).length, ord: xs.filter((x) => !x.owned && x.ordered).length }; };
const orderedTotal = (s) => orderedVols(s).length + extrasInfo(s).ord;
// 新刊：已經追上的作品（追新／已收齊），台灣又出了、還沒買也沒下單的集數（latest 是網路查到的出版進度）
function newVols(s) {
  const tw = s.latest?.tw; if (!tw || !['ongoing', 'done'].includes(s.status)) return [];
  const own = s.owned || []; const ord = new Set([...(s.ordered || []), ...(s.skip || [])]); const max = own.length ? Math.max(...own) : 0;
  const r = []; for (let v = max + 1; v <= tw; v++) if (!ord.has(v)) r.push(v);
  return r;
}
// [1,2,3,5,7,8] → 「1–3、5、7–8」，段數太多就截斷
function rangeText(nums, maxSeg = 5) {
  const seg = [];
  for (const n of nums) { const last = seg[seg.length - 1]; if (last && n === last[1] + 1) last[1] = n; else seg.push([n, n]); }
  const txt = seg.slice(0, maxSeg).map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join('、');
  return seg.length > maxSeg ? `${txt}…` : txt;
}

/* ---- 購買明細
   s.buys = [{ id, date:'YYYY-MM-DD'|null, vols:[集], xs:[相關書名], cost:整筆總價|null, per:{集或'x:書名': 單價}|null, src, note }]
   一筆＝一次購買，可以是一本、幾本或整套。per 有值＝每本各有價錢（整筆＝加總）；沒有 per＝只知道整筆總價，每本顯示均攤。
   s.spent（花費）／s.buyDate（最近購買日）由明細算出來，留著給書櫃排序和統計用 */
const buysOf = (s) => s.buys || [];
const buyN = (b) => (b.vols?.length || 0) + (b.xs?.length || 0);
const buyKeys = (b) => [...(b.vols || []), ...(b.xs || []).map((x) => 'x:' + x)];
function buyCost(b) {
  if (!b.per) return b.cost ?? null;
  const xs = buyKeys(b).map((k) => b.per[k]).filter((x) => x != null && x !== '');
  return xs.length ? xs.reduce((a, x) => a + Number(x), 0) : null;
}
// 這一本在這筆裡算多少：{ p, avg }，avg＝整筆總價均攤出來的
function itemCost(b, key) {
  if (b.per) { const p = b.per[key]; return p == null || p === '' ? null : { p: Number(p) }; }
  const c = buyCost(b); const n = buyN(b);
  if (c == null || !n) return null;
  return n === 1 ? { p: c } : { p: c / n, avg: true };
}
const byDate = (a, b) => (a.date || '9999').localeCompare(b.date || '9999');
function syncBuys(s) {
  if (!s.buys) return;
  const cs = s.buys.map(buyCost).filter((x) => x != null);
  s.spent = cs.length ? cs.reduce((a, x) => a + x, 0) : null;
  const ds = s.buys.map((b) => b.date).filter(Boolean).sort();
  s.buyDate = ds.length ? ds[ds.length - 1] : null;
}
// 每一集對應的購買（同一集買過兩次，以後買的為準）
function volBuyMap(s) {
  const m = new Map();
  for (const b of [...buysOf(s)].sort(byDate)) { for (const v of b.vols || []) m.set(v, b); for (const x of b.xs || []) m.set('x:' + x, b); }
  return m;
}
// 已收（含相關書）卻沒有購買紀錄的
function unrecorded(s) {
  const m = volBuyMap(s);
  return { vols: (s.owned || []).filter((v) => !m.has(v)).sort((a, b) => a - b), xs: (s.extras || []).filter((x) => x.owned && !m.has('x:' + x.name)).map((x) => x.name) };
}
const fmtDate = (d) => (d ? d.replace(/-/g, '/') : '日期不明');
const moneyR = (n) => money(n == null ? n : Math.round(n));
function buyLabel(s, b) {
  const v = [...(b.vols || [])].sort((p, q) => p - q);
  const parts = [];
  if (v.length) parts.push(s.total > 1 && v.length === s.total ? `全套 1–${s.total} 集` : `第 ${rangeText(v, 6)} 集`);
  if (b.xs?.length) parts.push(b.xs.join('、'));
  return parts.join('＋') || '（沒有選集數）';
}
/* ---- 每一本書的資料（書況等，屬於「這一本實體書」，不跟著購買走）
   s.books = { '集數' 或 'x:相關書名': { cond:書況分數 0–100, print:第幾刷, isbn, got:拿到日（和購買日不同才記）, note:書況備註 } } */
const toKey = (k) => (/^\d+$/.test(String(k)) ? +k : String(k));
const bookOf = (s, key) => s.books?.[String(key)] || null;
const bookIsbn = (s, key) => bookOf(s, key)?.isbn || (typeof key === 'string' ? (s.extras || []).find((x) => 'x:' + x.name === key)?.isbn : '') || '';
// 已收的書裡有打分數的平均
function condAvg(s) { const own = new Set(s.owned || []); const cs = Object.entries(s.books || {}).filter(([k, b]) => b.cond != null && own.has(+k)).map(([, b]) => b.cond); return cs.length ? Math.round(cs.reduce((a, x) => a + x, 0) / cs.length) : null; }
const condLv = (c) => (c == null ? '' : c >= 90 ? 'good' : c >= 70 ? 'mid' : 'low');
// 書況小標：分數色塊＋刷次＋備註（short＝明細頁用，備註截短）
function condHTML(bk, short = false) {
  if (!bk) return '';
  const parts = [];
  if (bk.cond != null) parts.push(`<b class="cond ${condLv(bk.cond)} num" title="書況分數">${bk.cond}</b>`);
  if (bk.print) parts.push(`<span class="num">${esc(bk.print)} 刷</span>`);
  if (bk.note) parts.push(`<span class="cnote">${esc(short && bk.note.length > 24 ? bk.note.slice(0, 24) + '…' : bk.note)}</span>`);
  return parts.join('');
}
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const I = {
  shelf: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 4h4v16H4zM10 4h4v16h-4zM16.2 5.2l3.8-1 3 15.4-3.8 1z" transform="translate(-1.5 0)"/></svg>',
  receipt: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h14v18l-2.3-1.6L14.3 21 12 19.4 9.7 21l-2.4-1.6L5 21z"/><path d="M9 8h6M9 12h6M9 16h3"/></svg>',
  chart: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l5-5 4 4 8-9"/><path d="M15 7h5v5"/></svg>',
  gear: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  search: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
  close: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  x: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  chev: '<svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>',
  sort: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4"/></svg>',
  plus: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"/></svg>',
  mag: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
  left: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>',
  right: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
  grid: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/></svg>',
  list: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/></svg>',
  cloud: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 19h10a4.5 4.5 0 0 0 .6-8.96A6 6 0 0 0 6.1 9.2 4.9 4.9 0 0 0 7 19z"/></svg>',};

function hue(str) { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function coverHTML(s, cls = '') {
  const ph = `<div class="ph" style="background:hsl(${hue(s.title)} 42% 38%)">${esc(s.title.slice(0, 14))}</div>`;
  const img = s.cover ? `<img src="${esc(s.cover)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-ph>` : '';
  return `<div class="cover ${cls}">${ph}${img}`;   // 呼叫端自己補 </div>，方便加徽章
}
// 封面載入失敗就露出底下的色塊
document.addEventListener('error', (e) => { if (e.target.matches?.('img[data-ph]')) e.target.remove(); }, true);

let toastTimer;
// action = { label: '復原', run() {} }：有動作的提示停久一點、可以點
function toast(msg, action) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${action ? `<button data-act="toastact">${esc(action.label)}</button>` : ''}`;
  t._run = action?.run || null; t.classList.toggle('act', !!action); t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.classList.remove('on', 'act'); t._run = null; }, action ? 6000 : 2200);
}
/* 復原：動作前先拍一份作品快照，提示列按「復原」就放回去 */
const snap = (s) => JSON.parse(JSON.stringify(s));
function undoable(msg, before, index) {
  toast(msg, { label: '復原', run() {
    if (!S.lib) return;   // 這段時間內已登出清除
    const i = S.lib.series.findIndex((x) => x.id === before.id);
    if (i >= 0) S.lib.series[i] = before; else S.lib.series.splice(Math.min(index ?? 0, S.lib.series.length), 0, before);
    if (S.lib.deleted?.[before.id]) delete S.lib.deleted[before.id];
    save(before, '復原'); refreshOpenSheet(); render(); toast('已復原');
  } });
}

/* ------------------------------------------------------------ GitHub */
function b64enc(str) {
  const bytes = new TextEncoder().encode(str); let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64dec(b64) {
  const bin = atob(b64.replace(/\s/g, '')); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
const gh = {
  hdr() { return { Authorization: `Bearer ${S.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }; },
  url(p) { return `https://api.github.com/repos/${S.repo}/contents/${p}`; },
  async fail(r) {
    let m = ''; try { m = (await r.json()).message || ''; } catch { /* */ }
    const e = new Error(
      r.status === 401 ? 'Token 無效或過期' :
      r.status === 403 ? (/rate limit/i.test(m) ? 'GitHub 呼叫次數用完，稍後再試' : 'Token 沒有這個 repo 的權限') :
      r.status === 404 ? '找不到資料 repo（或 token 沒權限）' : `GitHub ${r.status} ${m}`);
    e.status = r.status; return e;
  },
  async get(p) {
    const r = await fetch(this.url(p), { headers: this.hdr(), cache: 'no-store' });
    if (r.status === 404) return null;
    if (!r.ok) throw await this.fail(r);
    const j = await r.json();
    if (!j.content && j.download_url) { // >1MB 的檔案 contents API 不給內容
      const raw = await fetch(this.url(p), { headers: { ...this.hdr(), Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' });
      return { text: await raw.text(), sha: j.sha };
    }
    return { text: b64dec(j.content), sha: j.sha };
  },
  async put(p, text, sha, message) {
    const r = await fetch(this.url(p), { method: 'PUT', headers: { ...this.hdr(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, content: b64enc(text), ...(sha ? { sha } : {}) }) });
    if (!r.ok) throw await this.fail(r);
    return (await r.json()).content.sha;
  },
  async repoOK() {
    const r = await fetch(`https://api.github.com/repos/${S.repo}`, { headers: this.hdr(), cache: 'no-store' });
    if (!r.ok) throw await this.fail(r);
    const j = await r.json();
    if (!j.permissions?.push) throw new Error('Token 只有讀取權限，請把 Contents 設成 Read and write');
    return j;
  },
};

/* ------------------------------------------------------------ 同步 */
function setSync(state, msg) {
  S.sync = state; S.syncMsg = msg;
  document.querySelectorAll('.sync').forEach((el) => { el.dataset.s = state; el.querySelector('span').textContent = msg; });
  syncIcons();
  const b = $('#banner'); if (b) b.innerHTML = bannerHTML();
}
// 作品頁右上角的雲朵：綠＝已同步、橘＝待同步、紅＝失敗（點了重試）
function syncIcons() {
  document.querySelectorAll('.sync-ic').forEach((el) => { el.dataset.s = S.sync; el.title = S.syncMsg; el.setAttribute('aria-label', `同步狀態：${S.syncMsg}`); });
}
// 主區頂端的連線提示：沒 token 或同步失敗時才出現（設定頁本身就有狀態，不重複顯示）
function bannerHTML() {
  if (!S.lib || S.tab === 'settings') return '';
  if (!navigator.onLine) return `<div class="banner"><i></i><span>離線中，修改先存在這台，連上網路後會自動同步。</span></div>`;
  if (!S.token) return `<div class="banner"><i></i><span>還沒連線 GitHub，修改只會存在這台裝置。</span><button data-tab="settings">前往設定</button></div>`;
  if (S.sync === 'err') return `<div class="banner err"><i></i><span>同步失敗：${esc(S.syncMsg)}</span><button data-act="sync">重試</button></div>`;
  if (PWA.update) return `<div class="banner tip"><i></i><span>漫畫櫃有新版本。</span><button data-act="reload">更新</button></div>`;
  if (S.tab === 'shelf' && !isDesktop() && canOfferInstall() && !store.get(LS.installTip, 0)) return `<div class="banner tip"><i></i><span>把漫畫櫃裝到主畫面，像 App 一樣全螢幕開啟。</span><button data-act="install">安裝</button><button class="x" data-act="installtip-x" aria-label="不要再提示">${I.close}</button></div>`;
  return '';
}
function persist() {
  store.set(LS.lib, S.lib); store.set(LS.sha, S.sha); store.set(LS.dirty, S.dirty);
}
function merge(remote, local) {
  const deleted = { ...(remote.deleted || {}), ...(local.deleted || {}) };
  const map = new Map(remote.series.map((s) => [s.id, s]));
  for (const s of local.series) {
    const r = map.get(s.id);
    if (!r || (s.updated || '') > (r.updated || '')) map.set(s.id, s);
  }
  const series = [...map.values()].filter((s) => !deleted[s.id] || (s.updated || '') > deleted[s.id]);
  return { ...remote, series, deleted, updated: nowISO() };
}
async function pull({ quiet = false } = {}) {
  if (!S.token) { setSync('idle', '未連線'); return; }
  setSync('busy', '同步中');
  try {
    const [lib, pr] = await Promise.all([gh.get('library.json'), gh.get('prices.json').catch(() => null)]);
    if (pr) { try { S.prices = JSON.parse(pr.text); store.set(LS.prices, S.prices); } catch { /* 壞檔忽略 */ } }
    if (!lib) {
      if (S.lib) { S.sha = null; S.dirty = true; persist(); await push(); }
      else setSync('err', '資料 repo 是空的');
    } else {
      const remote = JSON.parse(lib.text);
      if (S.dirty && S.lib) { S.lib = merge(remote, S.lib); S.sha = lib.sha; persist(); await push(); }
      else { S.lib = remote; S.sha = lib.sha; persist(); setSync('ok', '已同步'); }
    }
    render();
    if (!quiet || !document.activeElement?.closest?.('.sheet input, .sheet textarea')) refreshOpenSheet();
  } catch (e) { setSync('err', e.message || '同步失敗'); if (!S.lib) render(); }   // 第一次載入失敗：骨架換回引導畫面
}
let pushTimer = null; let pushing = false; let pushAgain = false;
function schedulePush() { clearTimeout(pushTimer); setSync('busy', '待同步'); pushTimer = setTimeout(push, 1200); }
async function push() {
  clearTimeout(pushTimer);
  if (!S.token) { setSync('err', '未連線，只存在這台'); return; }
  if (pushing) { pushAgain = true; return; }
  pushing = true; setSync('busy', '同步中');
  const rev = S.rev;
  const message = `${isDesktop() ? '電腦' : '手機'}：${[...S.msgs].slice(0, 3).join('、') || '更新收藏'}`;
  S.msgs.clear();
  try {
    try {
      S.sha = await gh.put('library.json', JSON.stringify(S.lib, null, 1), S.sha, message);
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      const lib = await gh.get('library.json');          // 別台先改了：合併後再送一次
      S.lib = merge(JSON.parse(lib.text), S.lib);
      S.sha = await gh.put('library.json', JSON.stringify(S.lib, null, 1), lib.sha, message);
      render(); refreshOpenSheet();
    }
    if (S.rev === rev) S.dirty = false;
    persist(); setSync('ok', '已同步');
  } catch (e) { setSync('err', e.message || '同步失敗'); }
  finally { pushing = false; if (pushAgain || S.dirty) { pushAgain = false; if (S.dirty && S.rev !== rev) schedulePush(); } }
}
function save(s, what) {
  const t = nowISO();
  if (s) { s.updated = t; S.msgs.add(`${s.title}${what ? ' ' + what : ''}`); }
  S.lib.updated = t; S.dirty = true; S.rev++; persist(); schedulePush();
}
const refreshBanner = () => { const b = $('#banner'); if (b) b.innerHTML = bannerHTML(); };
window.addEventListener('online', () => { refreshBanner(); if (S.dirty) push(); });
window.addEventListener('offline', refreshBanner);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.token && !S.dirty && Date.now() - (S.lastPull || 0) > 60000) { S.lastPull = Date.now(); pull({ quiet: true }); }
});

/* ------------------------------------------------------------ 篩選、統計 */
function allSeries() { return S.lib?.series || []; }
function stats() {
  const ss = allSeries();
  const vols = ss.reduce((a, s) => a + ownedCount(s), 0);
  const spent = ss.reduce((a, s) => a + (Number(s.spent) || 0), 0);
  const watching = ss.reduce((a, s) => a + activeWatch(s).length, 0);
  const ordered = ss.reduce((a, s) => a + orderedTotal(s), 0);
  return { works: ss.length, vols, spent, watching, ordered, done: ss.filter((s) => s.status === 'done').length };
}
// 本月／上月花費（依購買明細的日期，用這台裝置的當地時間判斷月份）
const ymOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
function monthSpend() {
  const now = new Date(); const cur = ymOf(now); const prev = ymOf(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const r = { month: now.getMonth() + 1, sum: 0, n: 0, unk: 0, last: 0 };
  for (const s of allSeries()) for (const b of buysOf(s)) {
    const m = b.date?.slice(0, 7); const c = buyCost(b);
    if (m === cur) { r.sum += c || 0; r.n += buyN(b); if (c == null) r.unk++; } else if (m === prev) r.last += c || 0;
  }
  return r;
}
function monthSub(m) {
  return [m.n ? `${m.n} 本` : '這個月還沒買', m.unk ? `${m.unk} 筆沒填價錢` : ''].filter(Boolean).join('・');
}
function filterCount(f) { return allSeries().filter((s) => passFilter(s, f)).length; }
function passFilter(s, f) {
  switch (f) {
    case 'collecting': return s.status === 'partial' || s.status === 'ongoing';
    case 'ordered': return orderedTotal(s) > 0;
    case 'done': return s.status === 'done';
    case 'want': return s.status === 'want';
    case 'rare': return s.status === 'rare';
    case 'watching': return activeWatch(s).length > 0;
    default: return true;
  }
}
function visibleSeries() {
  const q = S.q.trim().toLowerCase();
  let list = allSeries().filter((s) => passFilter(s, S.filter));
  if (q) list = list.filter((s) => [s.title, s.keyword, s.note, s.subtitle, ...(s.extras || []).map((x) => x.name)].some((x) => (x || '').toLowerCase().includes(q)));
  const ratio = (s) => (goalOf(s) ? ownedCount(s) / goalOf(s) : 0);
  const cmp = {
    recent: (a, b) => (b.updated || '').localeCompare(a.updated || ''),
    name: (a, b) => a.title.localeCompare(b.title, 'zh-Hant'),
    progress: (a, b) => ratio(b) - ratio(a) || a.title.localeCompare(b.title, 'zh-Hant'),
    missing: (a, b) => {   // 有買、還沒齊、缺最少的排前面
      const m = (s) => { const o = ownedCount(s); const g = goalOf(s); return o && g > o ? g - o : 1e4 + (o ? 0 : 1); };
      return m(a) - m(b) || a.title.localeCompare(b.title, 'zh-Hant');
    },
    spent: (a, b) => (Number(b.spent) || 0) - (Number(a.spent) || 0) || a.title.localeCompare(b.title, 'zh-Hant'),
    buy: (a, b) => (b.buyDate || '').localeCompare(a.buyDate || '') || a.title.localeCompare(b.title, 'zh-Hant'),
    status: (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || (b.updated || '').localeCompare(a.updated || ''),
  }[S.sort] || ((a, b) => (b.updated || '').localeCompare(a.updated || ''));
  return list.sort(cmp);
}
// 快收齊：有買、還沒齊、缺最少的前幾部
function nearlyDone(n = 3) {
  return allSeries().map((s) => ({ s, miss: missingVols(s).length }))
    .filter(({ s, miss }) => ownedCount(s) > 0 && miss > 0)
    .sort((a, b) => a.miss - b.miss || a.s.title.localeCompare(b.s.title, 'zh-Hant')).slice(0, n);
}

/* ------------------------------------------------------------ 主畫面 */
function render() {
  renderNav();
  const v = $('#view');
  const page = S.tab === 'shelf' ? shelfHTML() : S.tab === 'ledger' ? ledgerHTML() : S.tab === 'prices' ? pricesHTML() : settingsHTML();
  v.innerHTML = `<div id="banner">${bannerHTML()}</div>${page}`;
  $('#fab').hidden = S.tab !== 'shelf' || !S.lib;
  // 卡片浮起動畫只在資料第一次出現時播；之後每次重畫（打字搜尋、點集數）都不要整片閃
  if (S.tab === 'shelf' && S.lib && !S.animDone) { $('#gridwrap')?.classList.add('anim'); S.animDone = true; }
}
function unseenNew() {
  if (!S.prices?.items) return 0;
  if (store.get(LS.seen, '') === S.prices.updated) return 0;
  return Object.values(S.prices.items).reduce((a, p) => a + (p.new || 0), 0);
}
function renderNav() {
  const tabs = [['shelf', '書櫃', I.shelf], ['ledger', '明細', I.receipt], ['prices', '行情', I.chart], ['settings', '設定', I.gear]];
  const n = unseenNew();
  updateBadge(n);
  $('#tabbar').innerHTML = tabs.map(([k, t, ic]) =>
    `<button class="tab" data-tab="${k}" ${S.tab === k ? 'aria-current="page"' : ''}>${ic}<span>${t}</span>${k === 'prices' && n ? `<span class="dot">${n}</span>` : ''}</button>`).join('');
  const st = stats();
  $('#side').innerHTML = `
    <div class="brand"><span class="stamp">漫</span>漫畫櫃</div>
    <button class="sync" data-s="${S.sync}" data-act="sync"><i></i><span>${esc(S.syncMsg)}</span></button>
    <nav>${tabs.map(([k, t, ic]) => `<button data-tab="${k}" ${S.tab === k ? 'aria-current="page"' : ''}>${ic}${t}${k === 'prices' && n ? `<span class="dot">${n}</span>` : ''}</button>`).join('')}</nav>
    ${S.lib ? `<div class="side-stats">
      <div><b class="num">${st.works}</b><span>部作品</span></div>
      <div><b class="num">${st.vols.toLocaleString()}</b><span>本已收</span>${st.ordered ? `<span class="osub">＋${st.ordered} 已下單</span>` : ''}</div>
      <div><b class="num">${money(st.spent)}</b><span>累計花費</span></div>
      <div><b class="num">${st.watching}</b><span>項追蹤行情</span></div>
      ${monthBtn('side-month')}</div>
    ${sideInsightsHTML()}` : ''}
    ${S.lib ? `<button class="btn primary block add" data-act="add">${I.plus}新增漫畫</button>` : ''}`;
  document.querySelectorAll('.sync').forEach((el) => { el.dataset.s = S.sync; el.querySelector('span').textContent = S.syncMsg; });
}

// 側欄：收藏狀態分布條＋快收齊前三名
// 本月花費按鈕（書櫃統計條／側欄／行情頁共用），點了到明細頁
function monthBtn(cls) {
  const m = monthSpend();
  return `<button class="${cls}" data-tab="ledger" title="看購買明細"><span class="ml">${m.month} 月花費</span><b class="num">${money(m.sum)}</b>
    <span class="ms">${monthSub(m)}</span><span class="mlast">上月 ${money(m.last)}</span></button>`;
}
function sideInsightsHTML() {
  const ss = allSeries(); if (!ss.length) return '';
  const cnt = Object.fromEntries(STATUS_ORDER.map((k) => [k, ss.filter((s) => s.status === k).length]));
  const bar = STATUS_ORDER.filter((k) => cnt[k]).map((k) =>
    `<i style="flex:${cnt[k]};background:${STATUS_COLOR[k]}" title="${STATUS[k].t} ${cnt[k]}"></i>`).join('');
  const legend = STATUS_ORDER.filter((k) => cnt[k]).map((k) =>
    `<span><i style="background:${STATUS_COLOR[k]}"></i>${STATUS[k].t}<b class="num">${cnt[k]}</b></span>`).join('');
  const near = nearlyDone();
  return `<div class="side-box"><h5>收藏狀態</h5><div class="dist">${bar}</div><div class="dist-legend">${legend}</div></div>
    ${near.length ? `<div class="side-box"><h5>快收齊</h5>${near.map(({ s, miss }) =>
      `<button class="near" data-open="${s.id}"><span>${esc(s.title)}</span><em>缺 ${miss} 集</em></button>`).join('')}</div>` : ''}`;
}

function onboardHTML() {
  return `<div class="onboard"><div class="stamp-big">漫</div><h3>連結你的漫畫資料</h3>
    <p>收藏清單存在你自己的私人 GitHub repo。<br>第一次使用要在這台裝置貼上一次存取 token。</p>
    <button class="btn primary" data-tab="settings">前往設定</button></div>`;
}

// 有 token、第一次載入還沒資料時，先畫灰色卡片，不要整頁空白
function skeletonHTML() {
  const cards = Array.from({ length: 12 }, (_, i) =>
    `<div class="card sk" style="animation-delay:${i * 30}ms"><div class="cover sk-b"></div><div class="sk-l"></div><div class="sk-l short"></div></div>`).join('');
  return `<h1 class="page-title">我的書櫃</h1><p class="page-sub">正在從 GitHub 載入收藏…</p><div class="grid anim">${cards}</div>`;
}
const loadingFirst = () => !S.lib && S.token && S.sync !== 'err';

function shelfHTML() {
  if (!S.lib) return loadingFirst() ? skeletonHTML() : `<h1 class="page-title">我的書櫃</h1>${onboardHTML()}`;
  const st = stats();
  return `
    <div class="stats">
      <div class="stat"><b class="num">${st.works}</b><span>部作品</span></div>
      <div class="stat"><b class="num">${st.vols.toLocaleString()}<small>本</small></b><span>已收藏</span>${st.ordered ? `<span class="osub">＋${st.ordered} 本已下單</span>` : ''}</div>
      <div class="stat"><b class="num">${money(st.spent)}</b><span>累計花費</span></div>
      ${monthBtn('stat smonth')}
    </div>
    <h1 class="page-title desk">我的書櫃</h1>
    <div class="tools">
      <label class="searchbox">${I.search}<input id="q" type="search" placeholder="搜尋書名、備註" value="${esc(S.q)}" autocomplete="off" enterkeyhint="search">
        <kbd class="desk-k" title="按 / 跳到搜尋">/</kbd>
        <span class="sort ${S.sort !== 'recent' ? 'on' : ''}">${I.sort}<span>${SORTS[S.sort]}</span><select data-sortsel aria-label="排序：${SORTS[S.sort]}">${Object.entries(SORTS).map(([k, t]) =>
          `<option value="${k}" ${k === S.sort ? 'selected' : ''}>${t}</option>`).join('')}</select></span>
        <button class="viewbtn" data-act="view" aria-label="${S.view === 'list' ? '改成封面牆' : '改成清單'}" title="${S.view === 'list' ? '改成封面牆' : '改成清單'}">${S.view === 'list' ? I.grid : I.list}</button></label>
      <div class="chips" role="toolbar">${FILTERS.map(([k, t]) =>
        `<button class="chip" data-filter="${k}" aria-pressed="${S.filter === k}">${t}<em class="num">${filterCount(k)}</em></button>`).join('')}</div>
    </div>
    <div id="gridwrap">${gridHTML()}</div>`;
}
// 書櫃主體：封面牆或清單；排序選「依狀態分段」時封面牆加段落標題
function gridHTML() {
  const list = visibleSeries();
  if (!list.length) {
    const narrowed = S.q.trim() || S.filter !== 'all';
    return `<div class="empty"><b>📭</b>${allSeries().length ? '沒有符合的漫畫' : '書櫃還是空的，按右下角＋新增第一部'}${
      narrowed ? '<br><button class="btn" data-act="clearq">清除搜尋和篩選</button>' : ''}</div>`;
  }
  if (S.view === 'list') return listHTML(list);
  if (S.sort !== 'status') return `<div class="grid">${list.map(cardHTML).join('')}</div>`;
  let i = 0;
  return STATUS_ORDER.map((k) => {
    const part = list.filter((s) => s.status === k); if (!part.length) return '';
    return `<section class="shelf-sec"><h2 class="sec-h"><i style="background:${STATUS_COLOR[k]}"></i>${STATUS[k].t}<em class="num">${part.length}</em></h2>
      <div class="grid">${part.map((s) => cardHTML(s, i++)).join('')}</div></section>`;
  }).join('');
}
function watchPin(s) {
  const aw = activeWatch(s); if (!aw.length) return '';
  const lows = aw.map((w) => priceOf(w.name)?.low?.price).filter((x) => x != null);
  const hot = aw.some((w) => priceOf(w.name)?.new);
  return `<span class="watchpin ${hot ? 'hot' : ''}">${lows.length ? money(Math.min(...lows)) : `${I.mag}${aw.length}`}</span>`;
}
// 收集程度：full＝全收、part＝收了一部分、none＝一本都沒有（書櫃上用顏色區分）
function collectLevel(s) { const own = ownedCount(s); return s.total && own >= goalOf(s) ? 'full' : own ? 'part' : 'none'; }
// 進度條：已收（實色）＋已下單（藍色斜紋）
function barHTML(s) {
  const own = ownedCount(s); const ord = orderedVols(s).length; const tot = goalOf(s);
  const p = tot ? Math.min(100, (own / tot) * 100) : 0; const o = tot ? Math.min(100 - p, (ord / tot) * 100) : 0;
  return `<span class="bar"><i style="width:${p}%"></i>${o ? `<i class="o" style="width:${o}%"></i>` : ''}</span>`;
}
// 「12/14」數字＋已下單幾本
function countHTML(s) {
  const own = ownedCount(s); const ord = orderedVols(s).length;
  const sk = skipVols(s);
  return `<span class="cnt num" ${sk.length ? `title="共 ${s.total} 集，第 ${rangeText(sk)} 集不收"` : ''}><b>${own}</b>/${s.total ? goalOf(s) : '?'}${ord ? `<em class="ordn">+${ord}</em>` : ''}</span>`;
}
function xtagHTML(s) {
  const xi = extrasInfo(s); if (!xi.n) return '';
  return `<span class="xtag ${xi.own === xi.n ? 'full' : ''}" title="其他相關書：已收 ${xi.own}／共 ${xi.n}${xi.ord ? `，已下單 ${xi.ord}` : ''}">相關書 <b class="num">${xi.own}/${xi.n}</b>${xi.ord ? `<em class="ordn">+${xi.ord}</em>` : ''}</span>`;
}
function cardHTML(s, i) {
  const own = ownedCount(s); const ord = orderedVols(s).length; const lv = collectLevel(s);
  const badge = STATUS[s.status]?.badge; const nv = newVols(s).length;
  // 一本都還沒買的「想買」不畫空進度條，改寫集數
  const prog = !own && (s.status === 'want' || s.status === 'rare')
    ? `<div class="prog want"><span>${ord ? `<em class="ordn">已下單 ${ord}</em>` : '還沒買'}</span><span class="num">${s.total ? `共 ${s.total} 集` : ''}</span></div>`
    : `<div class="prog">${barHTML(s)}${countHTML(s)}</div>`;
  return `<button class="card lv-${lv}" data-open="${s.id}" style="animation-delay:${Math.min(i, 18) * 18}ms">
    ${coverHTML(s)}${badge ? `<span class="badge ${s.status}">${badge}</span>` : ''}${nv ? `<span class="newpin" title="台灣新出、還沒買的集數">新刊 ${nv}</span>` : ''}${watchPin(s)}</div>
    <div class="t">${esc(s.title)}${s.subtitle ? ` <small>${esc(s.subtitle)}</small>` : ''}</div>
    ${prog}${xtagHTML(s)}
  </button>`;
}
// 清單檢視：桌面是可排序的表格，手機收成精簡列
function listHTML(list) {
  const H = (k, t, cls = '') => `<button class="${cls}" data-sortk="${k}" ${S.sort === k ? 'aria-sort="descending"' : ''}>${t}${S.sort === k ? ' ▾' : ''}</button>`;
  const head = `<div class="lrow lhead"><span></span>${H('name', '書名')}${H('status', '狀態', 'c-st')}${H('progress', '進度')}${H('missing', '缺集', 'c-miss')}
    ${H('spent', '花費', 'c-sp')}${H('buy', '購買日', 'c-buy')}${H('recent', '更新', 'c-up')}</div>`;
  const rows = list.map((s) => {
    const own = ownedCount(s); const ord = orderedVols(s); const nv = newVols(s).length;
    const miss = missingVols(s);
    const missTxt = !s.total ? '—' : !miss.length ? (ord.length ? '<span class="ordn">等到貨</span>' : '<span class="ok">收齊</span>') : !own && !ord.length ? `全部（${goalOf(s)}）` : rangeText(miss);
    const ordTxt = ord.length ? `<span class="ordn">訂 ${rangeText(ord, 3)}</span>` : '';
    const mob = [STATUS[s.status]?.t || '', s.total && miss.length && (own || ord.length) ?`缺 ${rangeText(miss, 3)}` : '', ordTxt, nv ? `<span class="newt">新刊 ${nv}</span>` : ''].filter(Boolean).join('・');
    const sub = [xtagHTML(s), nv ? `<span class="newt">新刊 ${nv}</span>` : ''].filter(Boolean).join('');
    return `<button class="lrow lv-${collectLevel(s)}" data-open="${s.id}">
      <span class="lc">${coverHTML(s)}</div></span>
      <span class="ln"><b>${esc(s.title)}</b>${s.subtitle ? ` <small>${esc(s.subtitle)}</small>` : ''}<em class="mob">${mob}</em>${xtagHTML(s) ? `<span class="lsub mob">${xtagHTML(s)}</span>` : ''}${sub ? `<span class="lsub dk">${sub}</span>` : ''}</span>
      <span class="c-st"><span class="pill st-${s.status}">${STATUS[s.status]?.t || ''}</span></span>
      ${!own && (s.status === 'want' || s.status === 'rare') ? `<span class="lp want">${ord.length ? `<em class="ordn">已下單 ${ord.length}</em>` : '還沒買'}${s.total ? `・共 ${s.total} 集` : ''}</span>`
        : `<span class="lp">${barHTML(s)}${countHTML(s)}</span>`}
      <span class="c-miss num">${missTxt}${ordTxt ? `　${ordTxt}` : ''}</span>
      <span class="c-sp num">${money(s.spent)}</span>
      <span class="c-buy num">${esc(s.buyDate || '—')}</span>
      <span class="c-up num">${s.updated ? fmtTime(s.updated).split(' ')[0] : '—'}</span>
    </button>`;
  }).join('');
  return `<div class="ltable">${head}${rows}</div>`;
}

/* ------------------------------------------------------------ 行情頁 */
function nextRun() {
  const n = new Date();
  for (const h of RUN_HOURS) { const t = new Date(n); t.setHours(h, 0, 0, 0); if (t > n) return t; }
  const t = new Date(n); t.setDate(t.getDate() + 1); t.setHours(RUN_HOURS[0], 0, 0, 0); return t;
}
function estimate(extra = 0) {
  const ss = allSeries();
  const mine = ss.reduce((a, s) => a + activeWatch(s).length, 0) + extra;
  const others = S.prices?.manualCount || 0;          // watchlist.toml 裡手動寫的
  const per = S.prices?.minutesPerItem || MIN_PER_ITEM;
  const total = mine + others;
  return { total, minutes: Math.round(total * per), over: total * per > RUN_LIMIT_MIN };
}
function pricesHTML() {
  if (!S.lib) return `<h1 class="page-title">行情追蹤</h1>${loadingFirst() ? '<p class="page-sub">正在從 GitHub 載入…</p>' : onboardHTML()}`;
  const P = S.prices; const est = estimate();
  const groups = allSeries().filter((s) => activeWatch(s).length)
    .map((s) => ({ s, items: activeWatch(s), hot: activeWatch(s).some((w) => priceOf(w.name)?.new) }))
    .sort((a, b) => (b.hot - a.hot) || a.s.title.localeCompare(b.s.title, 'zh-Hant'));
  const errs = P?.errors && Object.keys(P.errors).length ? `<div class="errs">⚠ 上次沒搜成功：${Object.keys(P.errors).map((k) => SOURCES[k] || k).join('、')}</div>` : '';
  let head = `<div class="runcard">
      <div class="r1"><b class="num">${est.total}</b><span>項在電腦上追蹤</span></div>
      <div class="r2">上次搜尋 ${P?.updated ? fmtTime(P.updated) : '還沒有結果'}　・　下次 ${fmtTime(nextRun().toISOString())}<br>
        跑一輪約 ${est.minutes} 分鐘${est.over ? '（超過 3 小時上限，建議關掉一些）' : ''}</div>${errs}</div>`;
  head += monthBtn('monthbar');
  if (!groups.length) {
    return `<h1 class="page-title">行情追蹤</h1><p class="page-sub">電腦每天 6／18 點搜尋二手價</p>${head}
      <div class="empty"><b>🔍</b>還沒有追蹤任何一本。<br>到書櫃點一部作品，按「加入行情搜尋」。</div>`;
  }
  // 來源篩選：只列出目前結果裡真的有的平台
  const watched = groups.flatMap((g) => g.items.map((w) => priceOf(w.name))).filter(Boolean);
  const srcs = Object.keys(SOURCES).filter((k) => watched.some((p) => (p.list || []).some((r) => r.source === k)));
  if (S.psrc !== 'all' && (srcs.length < 2 || !srcs.includes(S.psrc))) S.psrc = 'all';   // 篩選列不見時也要解除篩選
  const srcBar = srcs.length > 1 ? `<div class="chips psrc" role="toolbar" aria-label="來源">${[['all', '全部來源'], ...srcs.map((k) => [k, SOURCES[k]])].map(([k, t]) =>
    `<button class="chip" data-psrc="${k}" aria-pressed="${S.psrc === k}">${t}</button>`).join('')}</div>` : '';
  const body = groups.map(({ s, items }) => `
    <section class="pgroup">
      <div class="pgroup-h" data-open="${s.id}" role="button" tabindex="0" aria-label="開啟 ${esc(s.title)}">${coverHTML(s)}</div><b>${esc(s.title)}</b><small>${items.length} 項</small><span class="go">${I.right}</span></div>
      ${items.map((w) => priceItemHTML(w)).join('')}
    </section>`).join('');
  return `<h1 class="page-title">行情追蹤</h1><p class="page-sub">電腦每天 6／18 點搜尋露天、蝦皮、Yahoo、旋轉、FB，和書店有庫存的新書；點一項看在售清單</p>${head}${srcBar}<div class="prices-wrap">${body}</div>`;
}
// 選了單一來源時，重算該來源的筆數與最低價
function priceView(w) {
  const p = priceOf(w.name); if (!p || S.psrc === 'all') return p;
  const list = (p.list || []).filter((r) => r.source === S.psrc);
  const priced = list.filter((r) => r.price != null && !r.guess && !r.bundle && !r.odd).sort((a, b) => a.price - b.price);
  return { ...p, list, count: list.length, low: priced[0] || null, hist: null, new: list.filter((r) => r.new).length };
}
// 走勢的文字說明：電腦版滑鼠停在小圖上看，手機版展開那一項時直接列出
function trendText(hist) {
  if (!hist || hist.length < 2) return '';
  const ps = hist.map((h) => h[1]);
  return `${hist[0][0]} ${money(ps[0])} → ${hist[hist.length - 1][0]} ${money(ps[ps.length - 1])}（最低 ${money(Math.min(...ps))}／最高 ${money(Math.max(...ps))}）`;
}
// 每日最低價走勢小圖（電腦端 prices.json 的 hist：[[日期, 價格], ...]）
function sparkHTML(hist) {
  if (!hist || hist.length < 2) return '';
  const ps = hist.map((h) => h[1]); const lo = Math.min(...ps); const hi = Math.max(...ps); const W = 72; const H = 24;
  const pts = ps.map((v, i) => `${((i / (ps.length - 1)) * (W - 4) + 2).toFixed(1)},${(hi === lo ? H / 2 : H - 3 - ((v - lo) / (hi - lo)) * (H - 6)).toFixed(1)}`);
  const d = ps[ps.length - 1] - ps[0];
  const tip = trendText(hist);
  return `<span class="spark ${d < 0 ? 'down' : d > 0 ? 'up' : ''}" title="${esc(tip)}"><svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
    <polyline points="${pts.join(' ')}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${pts[pts.length - 1].split(',')[0]}" cy="${pts[pts.length - 1].split(',')[1]}" r="2.2" fill="currentColor"/></svg>
    <small class="num">${d === 0 ? '持平' : (d < 0 ? '↓' : '↑') + money(Math.abs(d))}</small></span>`;
}
function priceItemHTML(w) {
  const p = priceView(w);
  const deal = w.max_price && p?.low?.price != null && p.low.price <= w.max_price;
  const right = !p ? '<small>等電腦下一次搜尋</small>'
    : p.low ? `<b class="num">${money(p.low.price)}</b><small>${SOURCES[p.low.source] || p.low.source}・${p.count} 筆在售</small>`
    : `<small>${S.psrc !== 'all' ? (p.count ? `${p.count} 筆，價格要看貼文` : '這個來源沒有在售') : p.count ? `${p.count} 筆，價格要看貼文` : '目前沒有在售'}</small>`;
  const rows = (p?.list || []).map((r) => `<a class="prow" href="${esc(r.url)}" target="_blank" rel="noopener">
      <span class="src">${SOURCES[r.source] || r.source}</span><span class="tt">${esc(r.title)}${r.new ? '<span class="tag new">新</span>' : ''}${r.store ? '<span class="tag">書店有貨</span>' : ''}${r.bundle ? '<span class="tag">多本</span>' : ''}${r.n ? `<span class="tag">${r.n} 本</span>` : ''}${r.short ? `<span class="tag">缺 ${r.short} 集</span>` : ''}${r.odd && !r.short ? '<span class="tag">價格怪</span>' : ''}</span>
      <span class="pp num">${r.price == null ? '詢價' : (r.guess ? '約' : '') + money(r.price)}</span></a>`).join('');
  const tt = trendText(p?.hist);
  const trend = tt ? `<div class="prow trend"><span class="src">走勢</span><span class="tt">${esc(tt)}</span></div>` : '';
  const more = rows || trend;
  return `<div class="pitem ${deal ? 'deal' : ''} ${p && !p.count && S.psrc !== 'all' ? 'dim' : ''}" data-pitem>
    <button class="pitem-h" data-act="pexpand"><span class="n">${esc(w.name)}${p?.new ? `<span class="tag new">新 ${p.new}</span>` : ''}${deal ? '<span class="tag">低於上限</span>' : ''}<small>搜尋「${esc(w.query)}」${w.max_price ? `・上限 ${money(w.max_price)}` : ''}</small></span>
      ${sparkHTML(p?.hist)}<span class="p">${right}</span>${more ? I.chev : ''}</button>
    ${more ? `<div class="plist">${trend}${rows}</div>` : ''}</div>`;
}

/* ------------------------------------------------------------ 設定頁 */
function tokenURL() {
  const owner = S.repo.split('/')[0];
  const p = new URLSearchParams({ name: '漫畫櫃', description: '漫畫櫃網站讀寫收藏資料用', target_name: owner, expires_in: 'none', contents: 'write' });
  return `https://github.com/settings/personal-access-tokens/new?${p}`;
}
function settingsHTML() {
  const theme = store.get(LS.theme, 'auto');
  const st = stats();
  return `<h1 class="page-title">設定</h1><p class="page-sub">這些設定只存在這台裝置</p>
  <div class="settings-wrap"><div>
  <div class="setcard">
    <h4>GitHub 連線</h4>
    <p>收藏清單存在私人 repo <b>${esc(S.repo)}</b>，網站本身是公開的，所以每台裝置要貼一次只能存取那個 repo 的 token。</p>
    <ol>
      <li>按下方按鈕開 GitHub（要先登入）</li>
      <li>Repository access 選 <b>Only select repositories</b> → <b>${esc(S.repo.split('/')[1] || '')}</b></li>
      <li>Permissions → Repository → <b>Contents</b> 設 <b>Read and write</b></li>
      <li>Expiration 可選 No expiration，按 Generate token，複製貼到下面</li>
    </ol>
    <a class="btn dark block" href="${tokenURL()}" target="_blank" rel="noopener">到 GitHub 建立 token</a>
    <div class="row"><input class="input" id="tok" type="password" placeholder="github_pat_…" value="${esc(S.token)}" autocomplete="off" spellcheck="false">
      <button class="btn sm" data-act="tokshow" aria-label="顯示 token">顯示</button><button class="btn sm" data-act="tokpaste">貼上</button></div>
    <div class="row"><input class="input" id="repo" placeholder="帳號/repo" value="${esc(S.repo)}" autocomplete="off" spellcheck="false"></div>
    <div class="row"><button class="btn primary grow" data-act="savetoken">儲存並測試</button></div>
    <div class="status-line ${S.sync === 'ok' ? 'ok' : S.sync === 'err' ? 'err' : ''}" id="tokstat">${S.token ? `目前狀態：${esc(S.syncMsg)}` : '尚未設定'}</div>
  </div></div><div>
  <div class="setcard">
    <h4>資料</h4>
    <p>${st.works} 部作品・${st.vols} 本・最後更新 ${fmtTime(S.lib?.updated)}</p>
    <div class="row"><button class="btn grow" data-act="pull">重新同步</button><button class="btn grow" data-act="export">下載備份</button></div>
    <div class="row"><button class="btn danger grow" data-act="forget">登出並清除這台的資料</button></div>
  </div>
  ${pwaCardHTML()}
  <div class="setcard">
    <h4>外觀</h4>
    <div class="seg" style="margin-top:8px">${[['auto', '跟系統'], ['light', '淺色'], ['dark', '深色']].map(([k, t]) =>
      `<button data-theme-set="${k}" aria-pressed="${theme === k}">${t}</button>`).join('')}</div>
  </div>
  <div class="setcard">
    <h4>行情搜尋怎麼運作</h4>
    <p style="margin:0">在作品頁按「加入行情搜尋」→ 存到 GitHub → 家裡電腦每天 6／18 點排程開始前先讀這份清單，搜完把最低價寫回來，顯示在「行情」頁。電腦沒開機那次就跳過。</p>
  </div></div></div>`;
}

/* ------------------------------------------------------------ 抽屜（底部 sheet／桌面右側） */
const sheets = [];
function openSheet({ title, body, foot = '', tall = false, kind = '', data = {}, headExtra = '' }) {
  const scrim = document.createElement('div'); scrim.className = 'scrim';
  const el = document.createElement('section'); el.className = 'sheet' + (tall ? ' tall' : ''); el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
  el.dataset.kind = kind; Object.assign(el.dataset, data);
  el.innerHTML = `<div class="grab"></div><div class="sheet-head"><h3>${title}</h3>${headExtra}<button class="iconbtn" data-act="close" aria-label="關閉" title="關閉（Esc）">${I.close}</button></div>
    <div class="sheet-body">${body}</div>${foot ? `<div class="sheet-foot">${foot}</div>` : ''}`;
  $('#layers').append(scrim, el);
  scrim.addEventListener('click', () => closeTop());
  requestAnimationFrame(() => requestAnimationFrame(() => { scrim.classList.add('on'); el.classList.add('on'); }));
  sheets.push({ el, scrim });
  history.pushState({ sheet: sheets.length, tab: S.tab, d: history.state?.d || 0 }, '');   // 帶著分頁：按「下一頁」回到這筆時不會跳回書櫃
  enableDrag(el);
  document.body.style.overflow = 'hidden';
  return el;
}
function removeTop() {
  const top = sheets.pop(); if (!top) return;
  top.el.classList.remove('on'); top.scrim.classList.remove('on');
  setTimeout(() => { top.el.remove(); top.scrim.remove(); }, 320);
  if (!sheets.length) document.body.style.overflow = '';
}
function closeTop() { if (sheets.length) history.back(); }
// 關掉抽屜「之後」再做的事（例如接著開另一個抽屜）：等 popstate 真的處理完，不靠固定秒數猜
let afterPop = null;
function closeThen(fn) { afterPop = fn; closeTop(); }
let navPending = false;   // 已呼叫 history.back()、還在等 popstate
// 返回鍵：先關抽屜；沒有抽屜就切回上一個分頁（分頁也記在瀏覽紀錄裡，Android 返回鍵不會直接跳出）
window.addEventListener('popstate', (e) => {
  navPending = false;
  if (sheets.length) {
    removeTop();
    if (afterPop) { const fn = afterPop; afterPop = null; setTimeout(fn, 330); }
    return;
  }
  const t = e.state?.tab || 'shelf';
  if (t !== S.tab) showTab(t);
});
// 觸控的後續事件綁在手指按下的那個元素上：中途重畫把它拿掉時，脫離畫面的節點不會冒泡到 document，綁在節點本身才收得到
function trackTouch(target, { move, end, cancel }) {
  const off = () => {
    target.removeEventListener('touchmove', move); target.removeEventListener('touchend', onEnd); target.removeEventListener('touchcancel', onCancel);
  };
  const onEnd = (e) => { off(); end(e); };
  const onCancel = (e) => { off(); (cancel || end)(e); };
  target.addEventListener('touchmove', move, { passive: false });
  target.addEventListener('touchend', onEnd, { passive: false });
  target.addEventListener('touchcancel', onCancel);
}
// 手勢：從把手／標題列，或內容捲在最頂時往下拉 → 關閉；作品頁在封面區左右滑 → 換上一部／下一部
function enableDrag(el) {
  const body = () => $('.sheet-body', el);
  const reset = () => { el.style.transition = ''; el.style.transform = ''; };
  el.addEventListener('touchstart', (e) => {
    if (isDesktop() || e.touches.length > 1 || e.target.closest('input,textarea')) return;   // select 只在點一下時打開，拖曳不受影響
    const x0 = e.touches[0].clientX; const y0 = e.touches[0].clientY;
    const inHead = !!(e.target.closest('.grab,.sheet-head') && !e.target.closest('button'));
    const atTop = body().scrollTop <= 0;
    // 螢幕最左邊留給 iOS Safari 的返回手勢
    const hero = el.dataset.kind === 'series' && !!e.target.closest('.hero') && x0 > 24;
    if (!inHead && !atTop && !hero) return;
    const g = { mode: '', canDrag: inHead || atTop, dx: 0, dy: 0, done: false };
    trackTouch(e.target, {
      move(ev) {
        if (g.done) return;
        if (paint.active) { g.done = true; reset(); return; }
        const dx = ev.touches[0].clientX - x0; const dy = ev.touches[0].clientY - y0;
        if (!g.mode) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          if (hero && Math.abs(dx) > Math.abs(dy) * 1.4) g.mode = 'swipe';
          else if (g.canDrag && dy > Math.abs(dx) && body().scrollTop <= 0) { g.mode = 'drag'; el.style.transition = 'none'; }
          else { g.done = true; return; }
        }
        ev.preventDefault();
        if (g.mode === 'drag') { g.dy = Math.max(0, dy); el.style.transform = `translateY(${g.dy}px)`; }
        else g.dx = dx;
      },
      end() {
        if (g.done || !g.mode) return;
        if (g.mode === 'drag') { reset(); if (g.dy > 90) closeTop(); }
        else if (Math.abs(g.dx) > 60) stepSeries(el, g.dx < 0 ? 1 : -1);
      },
      cancel() { if (g.mode === 'drag') reset(); },   // 被系統打斷：不關、不換
    });
  }, { passive: true });
}
function topSheet() { return sheets[sheets.length - 1]?.el; }
function refreshOpenSheet() {
  for (const { el } of sheets) {
    if (el.dataset.kind === 'series') {
      const s = findSeries(el.dataset.id);
      if (!s) continue;
      const b = $('.sheet-body', el); const y = b.scrollTop; b.innerHTML = seriesBody(s); b.scrollTop = y;
    }
    if (el.dataset.kind === 'book' && !el.contains(document.activeElement)) drawBook(el);   // 正在打字的不要整頁重畫
  }
}
const findSeries = (id) => allSeries().find((s) => s.id === id);

/* ------------------------------------------------------------ 作品詳細 */
function openSeries(id) {
  const s = findSeries(id); if (!s) return;
  const el = openSheet({ title: '', body: seriesBody(s), tall: true, kind: 'series', data: { id },
    headExtra: `<button class="iconbtn deskflex" data-act="sprev" aria-label="上一部" title="上一部（←）">${I.left}</button>
      <button class="iconbtn deskflex" data-act="snext" aria-label="下一部" title="下一部（→）">${I.right}</button>
      <button class="iconbtn sync-ic" data-act="sync">${I.cloud}</button>` });
  syncIcons();
  // 開抽屜當下的順序先記住：之後編輯會讓排序／篩選變動，左右切換仍照原本書櫃上看到的順序走
  const order = visibleSeries().map((x) => x.id);
  el._order = order.includes(id) ? order : [id, ...order];
  if (!isDesktop() && !store.get(LS.tip, false)) {
    store.set(LS.tip, true);
    setTimeout(() => toast('小技巧：封面區左右滑換一部，往下拉關閉'), 700);
  }
}
// 抽屜裡直接換到上一部／下一部，不用關掉再開
function stepSeries(el, d) {
  const order = (el._order || visibleSeries().map((s) => s.id)).filter((x) => findSeries(x)); if (!order.length) return;
  const i = order.indexOf(el.dataset.id);
  const next = findSeries(order[i < 0 ? 0 : (i + d + order.length) % order.length]);
  el.dataset.id = next.id; el._lastVol = null;
  const b = $('.sheet-body', el); b.innerHTML = seriesBody(next); b.scrollTop = 0;
  b.classList.remove('swap-n', 'swap-p'); void b.offsetWidth; b.classList.add(d > 0 ? 'swap-n' : 'swap-p');
}
function seriesBody(s) {
  const own = ownedCount(s); const owned = new Set(s.owned || []); const ordered = new Set(orderedVols(s)); const skips = skipVols(s); const skipped = new Set(skips);
  const watchedVols = new Set((s.watch || []).filter((w) => w.on && w.volume).map((w) => w.volume));
  const vols = Array.from({ length: s.total || 0 }, (_, i) => i + 1).map((v) => {
    const st = owned.has(v) ? 'own' : ordered.has(v) ? 'ord' : skipped.has(v) ? 'skip' : 'none';
    return `<button class="vol num ${st === 'none' ? '' : st} ${st === 'none' && watchedVols.has(v) ? 'watched' : ''}" data-vol="${v}" aria-label="第 ${v} 集：${STATE_T[st]}">${v}</button>`;
  }).join('');
  const brush = S.brush || 'own';
  const st = STATUS[s.status] || STATUS.want;
  const watches = (s.watch || []).map((w) => {
    const p = priceOf(w.name);
    const price = !w.on ? '已暫停' : !p ? '等電腦下一次搜尋' : p.low ? `最低 <b class="num">${money(p.low.price)}</b>・${SOURCES[p.low.source] || ''}・${p.count} 筆在售` : (p.count ? `${p.count} 筆在售` : '目前沒有在售');
    return `<div class="watch ${w.on ? '' : 'off'}" data-wid="${w.id}">
      <div class="w-main"><div class="w-name">${esc(w.name)}</div><div class="w-q">搜「${esc(w.query)}」${w.max_price ? `・上限 ${money(w.max_price)}` : ''}</div><div class="w-price">${price}</div></div>
      <button class="switch" role="switch" aria-checked="${!!w.on}" data-act="wtoggle" aria-label="開關"></button>
      <button class="xbtn" data-act="wdel" aria-label="刪除">${I.x}</button></div>`;
  }).join('');
  const xi = extrasInfo(s);
  const extras = xi.n ? `<div class="section"><h4>其他相關書<em class="h-cnt num">已收 ${xi.own}/${xi.n}${xi.ord ? `<span class="ordn">・已下單 ${xi.ord}</span>` : ''}</em></h4>
    <div class="fields extras">${s.extras.map((x, i) => {
      const st = xState(x);
      const meta = [x.isbn && 'ISBN ' + x.isbn, x.date, x.price && money(x.price)].filter(Boolean).map(esc).join('・');
      return `<div class="x st-${st}"><div class="x-main"><b>${esc(x.name)}</b>${meta ? `<small class="num">${meta}</small>` : ''}</div>
        <div class="tri" role="group" aria-label="${esc(x.name)} 的狀態">${[['none', '未收'], ['ord', '下單'], ['own', '已收']].map(([k, t]) =>
          `<button data-extra="${i}" data-xs="${k}" class="t-${k}" aria-pressed="${st === k}">${t}</button>`).join('')}</div></div>`;
    }).join('')}</div></div>` : '';
  const ordList = [...ordered];
  const lt = s.latest; const nvs = newVols(s);
  // 每週排程查過但沒變化的作品不會改 latest.checked，最後檢查日記在整份資料的 latestChecked
  const chk = [lt?.checked, S.lib?.latestChecked].filter(Boolean).sort().pop();
  const pub = lt && (lt.tw || lt.jp) ? `<p class="pubinfo">${[
    lt.tw ? `台灣出到 <b class="num">第 ${lt.tw} 集</b>${lt.twDate ? `<small>（${esc(lt.twDate)}）</small>` : ''}` : '',
    lt.jp ? `日本 <b class="num">${lt.jp}</b> 集${lt.ended ? '・已完結' : ''}` : '',
    lt.twNext ? `下一集 ${esc(lt.twNext)}` : '',
    nvs.length ? `<span class="newt">新刊 ${rangeText(nvs, 3)} 還沒買</span>` : '',
  ].filter(Boolean).join('<i>・</i>')}<small class="chk">${chk ? `${esc(chk)} 檢查・家裡電腦每週一自動查新刊` : ''}</small></p>` : '';
  const log = s.log?.length ? `<div class="section"><h4>舊購買紀錄</h4><ul class="log">${s.log.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>` : '';
  const miss = missingVols(s);
  const nv = nextVol(s);
  const facts = [
    s.total && (own || ordList.length) && miss.length ? `缺 <b class="num">${rangeText(miss, 4)}</b>` : '',
    ordList.length ? `<span class="ordn">已下單 <b class="num">${rangeText(ordList, 4)}</b></span>` : '',
    skips.length ? `<span class="skipn">不收 <b class="num">第 ${rangeText(skips, 4)} 集</b></span>` : '',
    s.spent != null ? `已花 <b class="num">${money(s.spent)}</b>` : '',
    s.listPrice != null ? `定價 <b class="num">${money(s.listPrice)}</b>` : '',
    s.buyDate ? `購於 <b class="num">${esc(s.buyDate)}</b>` : '',
    condAvg(s) != null ? `書況平均 <b class="cond ${condLv(condAvg(s))} num">${condAvg(s)}</b>` : '',
  ].filter(Boolean).map((x) => `<span>${x}</span>`).join('');
  return `
  <div class="hero">
    <div class="bg" style="${s.cover ? `background-image:url('${esc(s.cover)}')` : `background:hsl(${hue(s.title)} 42% 45%)`}"></div>
    <button data-act="cover" aria-label="換封面" style="flex:none">${coverHTML(s)}</div></button>
    <div class="meta">
      <h2>${esc(s.title)}</h2>
      <div class="pills">
        <span class="pill st-${s.status}">${st.t} ▾<select data-f="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === s.status ? 'selected' : ''}>${v.t}</option>`).join('')}</select></span>
        <span class="pill">${esc(s.edition || '一般版')} ▾<select data-f="edition">${EDITIONS.map((e) => `<option ${e === s.edition ? 'selected' : ''}>${e}</option>`).join('')}</select></span>
        <span class="pill">${s.finished ? '已完結' : '連載中'} ▾<select data-f="finished"><option value="1" ${s.finished ? 'selected' : ''}>已完結</option><option value="0" ${!s.finished ? 'selected' : ''}>連載中</option></select></span>
      </div>
      <div class="prog-row"><div class="big-prog"><b class="num">${own}</b>/ ${s.total ? goalOf(s) : '?'} 集${skips.length ? `<small>（共 ${s.total} 集）</small>` : ''}</div>${orderedTotal(s)
        ? `<button class="arrive num" data-act="arrive" title="已下單的全部改成已收集">${I.check}${ordList.length > 1 && !xi.ord ? `${ordList.length} 集到貨` : arriveLabel(s)}</button>` : ''}${nv
        ? `<button class="nextvol num" data-act="nextvol" aria-label="${nvLabel(nv)}" title="${nvLabel(nv)}">${I.plus}第 ${nv.v} 集</button>` : ''}</div>
      ${facts ? `<div class="hero-facts">${facts}</div>` : ''}
    </div>
  </div>

  <div class="sd-cols"><div>
  <div class="section">
    <h4>集數
      <span class="stepper" style="margin-left:auto"><button data-act="total" data-d="-1" aria-label="減少集數">−</button><span class="num">${s.total || 0}</span><button data-act="total" data-d="1" aria-label="增加集數">＋</button></span></h4>
    ${pub}
    ${s.total ? `<div class="brush"><span>點一下標成</span><div class="seg">${[['own', '已收集'], ['ord', '已下單'], ['skip', '不收']].map(([k, t]) =>
        `<button data-brush="${k}" class="b-${k}" aria-pressed="${brush === k}"><i></i>${t}</button>`).join('')}</div></div>
      <div class="vols">${vols}</div>
      <div class="legend"><span><i class="own"></i>已收集</span><span><i class="ord"></i>已下單</span><span><i></i>未收集</span><span><i class="skip"></i>不收</span><span><i class="w"></i>追蹤中</span></div>
      <div class="vol-acts"><p class="hint"><span class="mob-i">長按後拖曳，可一次標一段</span><span class="desk-i">Shift＋點，可一次標一段</span>；再點一次同樣狀態＝改回未收集。「不收」＝有出但不打算收（像公式書），不算缺集</p>
        <button class="minibtn acc" data-act="allvol">全部已收</button><button class="minibtn" data-act="novol">清除</button></div>`
      : '<p class="hint">先用右上角＋設定出版集數。</p>'}
  </div>

  <div class="section">
    <h4>電腦行情搜尋<button class="act" data-act="addwatch">＋ 加入行情搜尋</button></h4>
    ${watches || '<p class="hint" style="margin-top:0">還沒有追蹤。加入後，家裡電腦每天 6／18 點會去露天、蝦皮、Yahoo、旋轉、FB 搜尋這本的二手價。</p>'}
  </div>
  </div><div>

  ${buysHTML(s)}

  <div class="section"><h4>資料</h4>
    <div class="fields">
      <div class="field"><label>書名</label><input data-f="title" value="${esc(s.title)}"></div>
      <div class="field"><label>搜尋用名稱</label><input data-f="keyword" value="${esc(s.keyword || '')}" placeholder="${esc(s.title)}"></div>
      <div class="field"><label>全套定價</label><input data-f="listPrice" type="number" inputmode="numeric" value="${s.listPrice ?? ''}" placeholder="—"></div>
      <div class="field col"><label>備註</label><textarea data-f="note" rows="2" placeholder="在哪買、缺哪集…">${esc(s.note || '')}</textarea></div>
    </div>
  </div>
  ${extras}${log}
  </div></div>
  <div class="section" style="margin-top:28px;display:flex;justify-content:space-between;align-items:center">
    <span class="hint" style="margin:0">更新於 ${fmtTime(s.updated)}</span>
    <button class="btn danger" data-act="delseries">刪除這部</button>
  </div>`;
}
/* ------------------------------------------------------------ 購買明細（作品頁） */
function buysHTML(s) {
  const bs = [...buysOf(s)].sort(byDate).reverse();
  const nr = unrecorded(s); const nrN = nr.vols.length + nr.xs.length;
  const fill = nrN ? `<div class="buy-miss"><span>${[nr.vols.length ? `第 ${rangeText(nr.vols, 4)} 集` : '', nr.xs.join('、')].filter(Boolean).join('、')} 已收，還沒有購買紀錄</span>
    <button class="minibtn acc" data-act="buyfill">補記</button></div>` : '';
  if (!bs.length) {
    return `<div class="section"><h4>購買明細<button class="act" data-act="addbuy">＋ 記一筆</button></h4>${fill}
      <p class="hint" style="margin-top:${fill ? 8 : 0}px">記下哪天買了哪幾集、花多少。整套買的填總價就好，之後也可以改成每本各自的價錢。</p></div>`;
  }
  const total = bs.map(buyCost).filter((x) => x != null).reduce((a, x) => a + x, 0);
  const hasCond = Object.values(s.books || {}).some((b) => b.cond != null || b.note);
  const mode = S.buyView || (hasCond ? 'vol' : 'batch');   // 有書況資料的作品先看每本
  let list;
  if (mode === 'batch') {
    list = bs.map((b) => {
      const c = buyCost(b); const n = buyN(b);
      const sub = b.per ? '各本單價' : n > 1 && c != null ? `每本約 ${moneyR(c / n)}` : '';
      return `<button class="buy" data-bid="${b.id}"><span class="bd num">${fmtDate(b.date)}</span>
        <span class="bm"><b>${esc(buyLabel(s, b))}</b>${n > 1 ? `<em class="num">${n} 本</em>` : ''}<small>${[b.src, b.note].filter(Boolean).map(esc).join('・')}</small></span>
        <span class="bp num"><b>${c == null ? '—' : money(c)}</b>${sub ? `<small>${sub}</small>` : ''}</span></button>`;
    }).join('');
  } else {
    const m = volBuyMap(s);
    const vs = [...new Set([...(s.owned || []), ...orderedVols(s), ...[...m.keys()].filter((k) => typeof k === 'number')])].sort((a, b) => a - b);
    const xs = [...new Set([...(s.extras || []).filter((x) => x.owned || x.ordered).map((x) => x.name), ...[...m.keys()].filter((k) => typeof k === 'string').map((k) => k.slice(2))])];
    const row = (key, label) => {
      const b = m.get(key); const ic = b && itemCost(b, key); const bk = bookOf(s, key);
      const got = bk?.got || b?.date;
      const cond = condHTML(bk);
      return `<button class="vrow ${b ? '' : 'none'}" data-vrow="${esc(String(key))}"><span class="vn num">${esc(label)}</span>
        <span class="vd num">${got ? fmtDate(got) : '—'}</span><span class="vs">${b ? esc(b.src || '') : ''}</span>
        <span class="vp num">${!b ? '<em>沒紀錄</em>' : ic ? `${ic.avg ? '<i title="整筆均攤">≈</i>' : ''}${moneyR(ic.p)}` : '—'}</span>
        ${cond ? `<span class="vx">${cond}</span>` : ''}</button>`;
    };
    list = `<div class="vtable">${vs.map((v) => row(v, `第 ${v} 集`)).join('')}${xs.map((x) => row('x:' + x, x)).join('')}</div>
      <p class="hint">日期是拿到書的日子；≈ 是整套／整批總價平均分到每本。點一列看這本的書況、ISBN，也可以改價錢。</p>`;
  }
  return `<div class="section"><h4>購買明細<em class="h-cnt num">${bs.length} 筆・${money(total)}</em><button class="act" data-act="addbuy">＋ 記一筆</button></h4>
    <div class="seg bseg">${[['batch', '依購買'], ['vol', '依每本']].map(([k, t]) => `<button data-bview="${k}" aria-pressed="${mode === k}">${t}</button>`).join('')}</div>
    ${fill}<div class="buys">${list}</div></div>`;
}

/* 記一筆／編輯購買：選集數（可長按拖曳）、整筆總價或每本單價、日期、來源、備註 */
function openBuyEditor(s, bid, preset = {}) {
  const b = bid ? buysOf(s).find((x) => x.id === bid) : null;
  const st = b
    ? { date: b.date || '', vols: new Set(b.vols || []), xs: new Set(b.xs || []), mode: b.per ? 'per' : 'total', cost: b.cost ?? '', per: { ...(b.per || {}) }, src: b.src || '', note: b.note || '', mark: true, focus: preset.focus, pick: !buyN(b) }
    : { date: preset.date ?? today(), vols: new Set(preset.vols || []), xs: new Set(preset.xs || []), mode: 'total', cost: '', per: {}, src: '', note: '', mark: true,
      pick: !(preset.vols?.length || preset.xs?.length) };   // 已經知道是哪幾本（編輯、補記）就先收起集數格，費用不會被擠到很下面
  const el = openSheet({ title: b ? '編輯購買紀錄' : '記一筆購買', kind: 'buy', tall: true, data: { id: s.id, bid: b ? b.id : '' }, body: '',
    foot: `${b ? '<button class="btn danger" data-act="buydel">刪除這筆</button>' : ''}<button class="btn primary grow" data-act="buysave">儲存</button>` });
  el._st = st; el._s = s;
  drawBuy(el);
  if (st.focus != null) setTimeout(() => $(`[data-bp="${CSS.escape(String(st.focus))}"]`, el)?.focus(), 360);
}
function buySum(st) {
  if (st.mode === 'total') return st.cost === '' || st.cost == null ? null : Number(st.cost);
  const ks = [...st.vols].map(String).concat([...st.xs].map((x) => 'x:' + x));
  const xs = ks.map((k) => st.per[k]).filter((x) => x != null && x !== '');
  return xs.length ? xs.reduce((a, x) => a + Number(x), 0) : null;
}
function buySumText(st) {
  const n = st.vols.size + st.xs.size; const c = buySum(st);
  if (st.mode === 'per') return c == null ? '合計 —' : `合計 <b class="num">${money(c)}</b>（${n} 本）`;
  return c == null || !n ? `共 ${n} 本` : `${n} 本・每本約 <b class="num">${moneyR(c / n)}</b>`;
}
function drawBuy(el) {
  const s = el._s; const st = el._st; const body = $('.sheet-body', el); const y = body.scrollTop;
  const other = volBuyMap(s); const bid = el.dataset.bid;
  const max = Math.max(s.total || 0, ...st.vols, 0);
  const chips = Array.from({ length: max }, (_, i) => i + 1).map((v) => {
    const ob = other.get(v); const elsewhere = ob && ob.id !== bid;
    return `<button class="vol num ${st.vols.has(v) ? 'own' : ''} ${elsewhere ? 'rec' : ''}" data-bvol="${v}" title="${elsewhere ? `已記在 ${fmtDate(ob.date)} 那筆` : ''}">${v}</button>`;
  }).join('');
  const xs = (s.extras || []).map((x) => `<button class="chip" data-bx="${esc(x.name)}" aria-pressed="${st.xs.has(x.name)}">${esc(x.name)}</button>`).join('');
  const srcs = [...new Set(allSeries().flatMap((x) => buysOf(x).map((b) => b.src)).filter(Boolean))].slice(0, 40);
  const keys = [...st.vols].sort((a, b) => a - b).map((v) => [String(v), `第 ${v} 集`]).concat([...st.xs].map((x) => ['x:' + x, x]));
  const perList = keys.map(([k, t]) => `<div class="field"><label>${esc(t)}</label><input data-bp="${esc(k)}" type="number" inputmode="numeric" value="${esc(st.per[k] ?? '')}" placeholder="—"></div>`).join('');
  const newOwn = [...st.vols].filter((v) => volState(s, v) === 'none').length + [...st.xs].filter((x) => !(s.extras || []).find((e) => e.name === x)?.owned).length;
  body.innerHTML = `
    <div class="buy-head">${coverHTML(s)}</div><b>${esc(s.title)}</b></div>
    <div class="fields">
      <div class="field"><label>購買日</label><input data-b="date" type="date" value="${esc(st.date)}"></div>
      <div class="field"><label>來源</label><input data-b="src" list="buy-src" value="${esc(st.src)}" placeholder="露爸、博客來、蝦皮、FB 社團…"></div>
    </div><datalist id="buy-src">${srcs.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
    <div class="section"><h4>買了哪幾本<em class="h-cnt num">已選 ${st.vols.size + st.xs.size} 本</em></h4>
      ${!st.pick ? `<button class="bpicked" data-act="bpick"><b>${esc(buyLabel(s, { vols: [...st.vols], xs: [...st.xs] }))}</b><span>改選集數</span></button>` : `
      ${max ? `<div class="vols">${chips}</div>` : '<p class="hint">這部還沒設定集數，先回作品頁用＋設定。</p>'}
      ${xs ? `<div class="bxs">${xs}</div>` : ''}
      <div class="vol-acts"><p class="hint"><span class="mob-i">長按後拖曳可一次選一段</span><span class="desk-i">Shift＋點可一次選一段</span>；有底線的集數已記在別筆</p>
        <button class="minibtn" data-act="bunrec">已收沒紀錄的</button><button class="minibtn" data-act="ball">全選</button><button class="minibtn" data-act="bnone">清除</button></div>`}
    </div>
    <div class="section"><h4>費用</h4>
      <div class="seg">${[['total', '整筆總價'], ['per', '每本單價']].map(([k, t]) => `<button data-bmode="${k}" aria-pressed="${st.mode === k}">${t}</button>`).join('')}</div>
      ${st.mode === 'total'
        ? `<div class="fields" style="margin-top:10px"><div class="field"><label>總價</label><input data-b="cost" type="number" inputmode="numeric" value="${esc(st.cost ?? '')}" placeholder="含運費，送的填 0"></div></div>`
        : keys.length ? `<div class="fields perlist" style="margin-top:10px">${perList}</div>
          <div class="row fillrow"><input class="input" data-b="fill" type="number" inputmode="numeric" placeholder="同一個價錢"><button class="minibtn" data-act="bfill">全部填入</button></div>`
          : '<p class="hint">先在上面選集數。</p>'}
      <p class="hint bsum">${buySumText(st)}</p>
    </div>
    <div class="fields"><div class="field col"><label>備註</label><textarea data-b="note" rows="2" placeholder="書況、有無章釘、合購…">${esc(st.note)}</textarea></div></div>
    ${newOwn ? `<label class="chk"><input type="checkbox" data-b="mark" ${st.mark ? 'checked' : ''}><span>儲存時把其中 ${newOwn} 本未收集的標成已收集</span></label>` : ''}`;
  body.scrollTop = y;
}
function saveBuy(el) {
  const s = findSeries(el.dataset.id) || el._s; const st = el._st;
  const vols = [...st.vols].sort((a, b) => a - b); const xs = [...st.xs];
  if (!vols.length && !xs.length) { toast('先選買了哪幾本'); return; }
  const num = (x) => (x === '' || x == null || Number.isNaN(Number(x)) ? null : Number(x));
  const rec = { id: el.dataset.bid || uid('b-'), date: st.date || null, vols, ...(xs.length ? { xs } : {}), cost: null, per: null, src: st.src.trim(), note: st.note.trim() };
  if (st.mode === 'per') { rec.per = {}; for (const k of buyKeys(rec)) rec.per[k] = num(st.per[k]); }
  else rec.cost = num(st.cost);
  const before = snap(s);
  s.buys = buysOf(s).filter((b) => b.id !== rec.id).concat(rec);
  if (st.mark) {
    const own = new Set(s.owned || []); const ord = new Set(s.ordered || []);
    for (const v of vols) if (!own.has(v) && !ord.has(v)) own.add(v);
    s.owned = [...own].sort((a, b) => a - b);
    if (s.skip) { s.skip = s.skip.filter((v) => !own.has(v)); if (!s.skip.length) delete s.skip; }   // 不收的後來還是買了
    if (vols.length && Math.max(...vols) > (s.total || 0)) s.total = Math.max(...vols);
    for (const x of s.extras || []) if (xs.includes(x.name) && !x.owned && !x.ordered) x.owned = true;
  }
  syncBuys(s); autoStatus(s); save(s, '購買明細');
  closeTop(); refreshOpenSheet(); render();
  undoable(`已記下 ${buyLabel(s, rec)}${buyCost(rec) != null ? ` ${money(buyCost(rec))}` : ''}`, before);
}

/* ------------------------------------------------------------ 單本書：購買、拿到日、書況、刷次、ISBN */
const COND_PRESETS = [[100, '全新'], [95, '近全新'], [85, '良好'], [70, '普通'], [50, '舊']];
// 上一本／下一本的順序：1～集數（含已收超過集數的）＋相關書
function bookKeyList(s) {
  const max = Math.max(s.total || 0, ...(s.owned || []), ...(s.ordered || []), ...buysOf(s).flatMap((b) => b.vols || []), 0);
  return [...Array.from({ length: max }, (_, i) => i + 1), ...(s.extras || []).map((x) => 'x:' + x.name)];
}
const keyLabel = (key) => (typeof key === 'number' ? `第 ${key} 集` : key.slice(2));
function openBook(s, key) {
  const el = openSheet({ title: '', kind: 'book', tall: true, data: { id: s.id, key: String(key) }, body: '',
    headExtra: `<button class="iconbtn" data-act="bkprev" aria-label="上一本" title="上一本">${I.left}</button><button class="iconbtn" data-act="bknext" aria-label="下一本" title="下一本">${I.right}</button>` });
  drawBook(el);
}
function drawBook(el) {
  const s = findSeries(el.dataset.id); if (!s) return;
  const key = toKey(el.dataset.key); const bk = bookOf(s, key) || {};
  const b = volBuyMap(s).get(key); const ic = b && itemCost(b, key);
  const x = typeof key === 'string' ? (s.extras || []).find((e) => 'x:' + e.name === key) : null;
  const st = x ? xState(x) : volState(s, key);
  $('.sheet-head h3', el).textContent = `${keyLabel(key)}`;
  const buy = b ? `<button class="buy" data-act="bkbuy"><span class="bd num">${fmtDate(b.date)}</span>
      <span class="bm"><b>${esc(buyLabel(s, b))}</b>${buyN(b) > 1 ? `<em class="num">${buyN(b)} 本</em>` : ''}<small>${[b.src, b.note].filter(Boolean).map(esc).join('・')}</small></span>
      <span class="bp num"><b>${ic ? `${ic.avg ? '≈' : ''}${moneyR(ic.p)}` : '—'}</b><small>${ic?.avg ? `整筆 ${money(buyCost(b))} 均攤` : '這本'}</small></span></button>`
    : `<p class="hint" style="margin:0 2px 8px">這本還沒有購買紀錄。</p><button class="btn block" data-act="bkbuy">${I.plus}記一筆購買</button>`;
  const body = $('.sheet-body', el); const y = body.scrollTop;
  body.innerHTML = `
    <div class="buy-head">${coverHTML(s)}</div><div><b>${esc(s.title)}</b><small class="bk-st st-${st}">${STATE_T[st]}</small></div></div>
    <div class="section"><h4>購買${b && ic ? `<em class="h-cnt">${b.per ? '單本計價' : buyN(b) > 1 ? '整筆均攤' : ''}</em>` : ''}</h4>${b ? `<div class="buys">${buy}</div>
      <p class="hint">點上面可以改這筆的日期、金額${buyN(b) > 1 ? '，或改成每本各自的價錢' : ''}。</p>` : buy}</div>
    <div class="section"><h4>書況${bk.cond != null ? `<b class="cond big ${condLv(bk.cond)} num">${bk.cond}</b>` : ''}</h4>
      <div class="chips cond-chips">${COND_PRESETS.map(([v, t]) => `<button class="chip" data-cond="${v}" aria-pressed="${bk.cond === v}">${t}<em class="num">${v}</em></button>`).join('')}</div>
      <div class="fields" style="margin-top:10px">
        <div class="field"><label>書況分數</label><input data-k="cond" type="number" inputmode="numeric" min="0" max="100" value="${bk.cond ?? ''}" placeholder="0–100，100＝全新"></div>
        <div class="field col"><label>書況備註</label><textarea data-k="note" rows="2" placeholder="泛黃、有章釘、書腰、磨書…">${esc(bk.note || '')}</textarea></div>
      </div></div>
    <div class="section"><h4>這本的資料</h4><div class="fields">
      <div class="field"><label>拿到日</label><input data-k="got" type="date" value="${esc(bk.got || '')}" title="和購買日不同時才需要填"></div>
      <div class="field"><label>第幾刷</label><input data-k="print" inputmode="numeric" value="${esc(bk.print || '')}" placeholder="—"></div>
      <div class="field"><label>ISBN</label><input data-k="isbn" value="${esc(bookIsbn(s, key))}" placeholder="—" spellcheck="false"></div>
    </div><p class="hint">拿到日空著＝跟購買日同一天${b?.date ? `（${fmtDate(b.date)}）` : ''}。</p></div>`;
  body.scrollTop = y;
}
function setBook(s, key, k, v) {
  const id = String(key); const bk = { ...(s.books?.[id] || {}) };
  if (v === '' || v == null) delete bk[k]; else bk[k] = v;
  s.books = { ...(s.books || {}) };
  if (Object.keys(bk).length) s.books[id] = bk; else delete s.books[id];
  save(s, `${keyLabel(key)} 書況`);
}

/* ------------------------------------------------------------ 明細頁：所有購買，依月份 */
function ledgerRows() {
  return allSeries().flatMap((s) => buysOf(s).map((b) => ({ s, b, c: buyCost(b), n: buyN(b) })));
}
function ledgerHTML() {
  if (!S.lib) return loadingFirst() ? skeletonHTML() : `<h1 class="page-title">購買明細</h1>${onboardHTML()}`;
  const all = ledgerRows();
  const years = [...new Set(all.map((r) => r.b.date?.slice(0, 4) || '不明'))].sort((a, b) => (a === '不明') - (b === '不明') || b.localeCompare(a));   // 日期不明放最後
  if (S.ly && S.ly !== 'all' && S.ly !== 'norec' && !years.includes(S.ly)) S.ly = 'all';
  const norecN = allSeries().filter((s) => { const u = unrecorded(s); return u.vols.length + u.xs.length; }).length;
  const chips = [['all', '全部'], ...years.map((y) => [y, y === '不明' ? '日期不明' : y]), ...(norecN ? [['norec', '缺紀錄']] : [])];
  const ly = S.ly || 'all';
  return `<h1 class="page-title">購買明細</h1><p class="page-sub">每一筆購買：哪天、買了哪幾本、花多少；點一列打開作品</p>
    <div class="tools">
      <label class="searchbox">${I.search}<input id="lq" type="search" placeholder="搜尋書名、來源、備註" value="${esc(S.lq || '')}" autocomplete="off" enterkeyhint="search">
        <button class="viewbtn" data-act="lview" aria-label="${S.lview === 'vol' ? '改成依購買' : '改成依每本'}" title="${S.lview === 'vol' ? '改成依購買' : '改成依每本'}">${S.lview === 'vol' ? I.list : I.grid}</button></label>
      <div class="chips" role="toolbar">${chips.map(([k, t]) => `<button class="chip" data-ly="${k}" aria-pressed="${ly === k}">${t}${k === 'norec' ? `<em class="num">${norecN}</em>` : ''}</button>`).join('')}</div>
    </div>
    <div id="ledgerwrap">${ledgerBody()}</div>`;
}
function ledgerBody() {
  const ly = S.ly || 'all';
  if (ly === 'norec') {
    const list = allSeries().map((s) => ({ s, u: unrecorded(s) })).filter(({ u }) => u.vols.length + u.xs.length)
      .sort((a, b) => a.s.title.localeCompare(b.s.title, 'zh-Hant'));
    return `<p class="hint" style="margin:0 2px 10px">這些作品有標成已收集、但還沒有購買紀錄的集數，點了進作品頁按「補記」。</p>
      <div class="ledger">${list.map(({ s, u }) => `<button class="lg" data-open="${s.id}"><span class="lc">${coverHTML(s)}</div></span>
      <span class="lm"><b>${esc(s.title)}</b><small>${[u.vols.length ? `第 ${rangeText(u.vols, 4)} 集` : '', u.xs.join('、')].filter(Boolean).join('、')}</small></span>
      <span class="lgp num"><b>${u.vols.length + u.xs.length}</b><small>本</small></span></button>`).join('')}</div>`;
  }
  const q = (S.lq || '').trim().toLowerCase();
  let rows = ledgerRows().filter((r) => ly === 'all' || (r.b.date?.slice(0, 4) || '不明') === ly);
  if (q) rows = rows.filter((r) => [r.s.title, r.s.keyword, r.b.src, r.b.note, ...(r.b.xs || [])].some((x) => (x || '').toLowerCase().includes(q)));
  rows.sort((a, b) => (b.b.date || '').localeCompare(a.b.date || '') || a.s.title.localeCompare(b.s.title, 'zh-Hant'));
  if (!rows.length) return `<div class="empty"><b>🧾</b>${ledgerRows().length ? '沒有符合的購買紀錄' : '還沒有購買紀錄，到作品頁按「＋ 記一筆」'}</div>`;
  const known = rows.filter((r) => r.c != null);
  const sum = known.reduce((a, r) => a + r.c, 0); const items = rows.reduce((a, r) => a + r.n, 0);
  const knownItems = known.reduce((a, r) => a + r.n, 0);
  const head = `<div class="stats lstats">
      <div class="stat"><b class="num">${money(sum)}</b><span>合計</span></div>
      <div class="stat"><b class="num">${items.toLocaleString()}<small>本</small></b><span>${rows.length} 筆購買</span></div>
      <div class="stat"><b class="num">${knownItems ? moneyR(sum / knownItems) : '—'}</b><span>平均每本</span></div>
    </div><div class="lacts"><button class="minibtn" data-act="csv">下載 CSV（每本一列）</button></div>`;
  const groups = new Map();
  for (const r of rows) { const k = r.b.date?.slice(0, 7) || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  const vol = S.lview === 'vol';
  const body = [...groups].map(([k, rs]) => {
    const sub = rs.filter((r) => r.c != null).reduce((a, r) => a + r.c, 0);
    const title = k ? `${k.slice(0, 4)} 年 ${+k.slice(5)} 月` : '日期不明';
    const items2 = vol ? rs.flatMap((r) => buyKeys(r.b).map((key) => ({ r, key }))) : null;
    const lines = vol
      ? items2.map(({ r, key }) => { const ic = itemCost(r.b, key); const cond = condHTML(bookOf(r.s, key), true);
        return `<button class="lg slim" data-book="${r.s.id}" data-key="${esc(String(key))}"><span class="ld num">${r.b.date ? +r.b.date.slice(8) : ''}</span>
          <span class="lm"><b>${esc(r.s.title)}</b><small>${typeof key === 'number' ? `第 ${key} 集` : esc(key.slice(2))}${r.b.src ? `・${esc(r.b.src)}` : ''}</small>${cond ? `<span class="vx">${cond}</span>` : ''}</span>
          <span class="lgp num"><b>${ic ? `${ic.avg ? '≈' : ''}${moneyR(ic.p)}` : '—'}</b></span></button>`; }).join('')
      : rs.map((r) => `<button class="lg" data-open="${r.s.id}"><span class="lc">${coverHTML(r.s)}</div></span>
          <span class="lm"><b>${esc(r.s.title)}</b><small>${esc(buyLabel(r.s, r.b))}${r.n > 1 ? `（${r.n} 本）` : ''}${r.b.src ? `・${esc(r.b.src)}` : ''}</small>${r.b.note ? `<small class="ln2">${esc(r.b.note)}</small>` : ''}</span>
          <span class="lgp num"><b>${r.c == null ? '—' : money(r.c)}</b><small>${r.b.date ? `${+r.b.date.slice(5, 7)}/${+r.b.date.slice(8)}` : ''}</small></span></button>`).join('');
    return `<section class="lmonth"><h2 class="sec-h">${title}<em class="num">${money(sub)}</em></h2><div class="ledger">${lines}</div></section>`;
  }).join('');
  return head + body;
}
function exportCSV() {
  const q = (x) => { const t = String(x ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const lines = [['書名', '集數', '購買日', '拿到日', '這本費用', '計價', '整筆總價', '整筆本數', '來源', '購買備註', '書況分數', '第幾刷', 'ISBN', '書況備註'].join(',')];
  const rows = ledgerRows().sort((a, b) => byDate(a.b, b.b) || a.s.title.localeCompare(b.s.title, 'zh-Hant'));
  for (const { s, b, c, n } of rows) {
    for (const key of buyKeys(b)) {
      const ic = itemCost(b, key); const bk = bookOf(s, key) || {};
      lines.push([s.title, typeof key === 'number' ? key : key.slice(2), b.date || '', bk.got || b.date || '', ic ? Math.round(ic.p * 100) / 100 : '', b.per ? '單本' : n > 1 ? '整筆均攤' : '單本', c ?? '', n, b.src || '', b.note || '',
        bk.cond ?? '', bk.print || '', bookIsbn(s, key), bk.note || ''].map(q).join(','));
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv' }));
  a.download = `漫畫購買明細-${today()}.csv`; a.click();
}

// 「下一集」：已收最大集數的下一集；已經收到最後一集但中間有缺 → 補最前面缺的；全收齊又還在連載 → 新出的一集（集數＋1）
function nextVol(s) {
  const own = s.owned || []; const ord = new Set(orderedVols(s)); const skip = new Set(s.skip || []); let max = own.length ? Math.max(...own) : 0;
  while (ord.has(max + 1) || skip.has(max + 1)) max++;   // 緊接著的已下單集數有著落了、不收的不用買，往後找
  if (s.total && max < s.total) return { v: max + 1 };
  if (ord.size) max = Math.max(max, ...ord);
  const miss = missingVols(s); if (miss.length) return { v: miss[0] };
  if (!s.finished) return { v: Math.max(s.total || 0, max) + 1, grow: true };
  return null;
}
const nvLabel = (nv) => (nv.grow ? `買了新出的第 ${nv.v} 集` : `第 ${nv.v} 集買了`);
function markNext(s) {
  const nv = nextVol(s); if (!nv) return;
  const before = snap(s);
  if (nv.grow && nv.v > (s.total || 0)) s.total = nv.v;
  setVols(s, nv.v, nv.v, 'own');
  autoStatus(s); save(s, `第${nv.v}集`);
  if (navigator.vibrate) navigator.vibrate(10);
  refreshOpenSheet(); render();
  undoable(`${s.title} 第 ${nv.v} 集已收${nv.grow ? `（共 ${nv.v} 集）` : ''}`, before);
}
// 到貨按鈕上的字：只有集數就寫「第 N 集」，連相關書也有就寫本數
function arriveLabel(s) {
  const ord = orderedVols(s); const xo = extrasInfo(s).ord;
  if (!xo) return ord.length === 1 ? `第 ${ord[0]} 集到貨` : `第 ${rangeText(ord)} 集到貨`;
  return `已下單 ${ord.length + xo} 本到貨`;
}
// 已下單的集數和相關書全部到貨 → 已收集
function arrive(s) {
  const ord = orderedVols(s); const xs = (s.extras || []).filter((x) => !x.owned && x.ordered);
  if (!ord.length && !xs.length) return;
  const before = snap(s); const label = arriveLabel(s);
  s.owned = [...new Set([...(s.owned || []), ...ord])].sort((a, b) => a - b); s.ordered = [];
  xs.forEach((x) => { x.owned = true; x.ordered = false; });
  autoStatus(s); save(s, label);
  if (navigator.vibrate) navigator.vibrate(10);
  refreshOpenSheet(); render();
  undoable(`${s.title} ${label}`, before);
}
// 書櫃長按封面：快速動作
function openQuick(id) {
  const s = findSeries(id); if (!s) return;
  const nv = nextVol(s);
  openSheet({ title: '快速動作', kind: 'quick', data: { id }, body: `
    <div class="qhead">${coverHTML(s)}</div><div><b>${esc(s.title)}</b><small>${STATUS[s.status]?.t || ''}・已收 ${ownedCount(s)}／${s.total ? goalOf(s) : '?'} 集${orderedVols(s).length ? `・已下單 ${orderedVols(s).length}` : ''}</small></div></div>
    <div class="qlist">
      ${orderedTotal(s) ? `<button class="btn block arrive-b" data-act="qarrive">${I.check}${arriveLabel(s)}</button>` : ''}
      ${nv ? `<button class="btn primary block" data-act="qnext">${I.plus}${nvLabel(nv)}</button>` : ''}
      <button class="btn block" data-act="qbuy">記一筆購買</button>
      <button class="btn block" data-act="qopen">開啟作品頁</button>
      <button class="btn block" data-act="qwatch">加入行情搜尋</button>
    </div>` });
}
function autoStatus(s) {
  const own = ownedCount(s);
  if (s.total && own >= goalOf(s)) { if (['partial', 'want', 'rare', 'ongoing', 'done'].includes(s.status)) s.status = s.finished ? 'done' : 'ongoing'; }
  else if ((own > 0 || orderedVols(s).length) && ['want', 'rare', 'done'].includes(s.status)) s.status = 'partial';   // 下單了也算開始收
  else if (own === 0 && !orderedVols(s).length && s.status === 'partial') s.status = 'want';
}

/* ------------------------------------------------------------ 加入行情搜尋 */
function openWatchComposer(s) {
  const owned = new Set([...(s.owned || []), ...(s.ordered || []), ...(s.skip || [])]);   // 已下單、不收的不用再找
  const watched = new Set((s.watch || []).map((w) => w.volume).filter(Boolean));
  const missing = Array.from({ length: s.total || 0 }, (_, i) => i + 1).filter((v) => !owned.has(v) && !watched.has(v));
  // 一本都還沒有（也沒下單）的，多半是想整套買，預設「整套」
  const st = { mode: s.total && owned.size ? 'vols' : 'set', ed: s.edition || '一般版', vols: new Set(missing.slice(0, 6)), kw: s.keyword || s.title,
    must: (s.keyword || s.title).trim().split(/\s+/)[0], max: '', cname: '', cquery: '', cmust: '' };
  const el = openSheet({ title: '加入行情搜尋', body: '', tall: true, kind: 'watch',
    foot: '<button class="btn grow" data-act="close">取消</button><button class="btn primary grow" data-act="wsave">加入</button>' });
  el._st = st; el._s = s;
  drawComposer(el);
}
function composerItems(el) {
  const { _st: st, _s: s } = el;
  const edw = ED_WORD[st.ed]; const kw = st.kw.trim() || s.title;
  const mustBase = [st.must.trim() || kw];
  const ex = st.ed === '一般版' ? Object.values(ED_WORD) : [];
  const label = `${s.title}${st.ed !== '一般版' ? ' ' + st.ed : ''}`;
  const base = { must: edw ? [...mustBase, edw] : mustBase, ...(ex.length ? { exclude: ex } : {}), ...(st.max ? { max_price: Number(st.max) } : {}) };
  if (st.mode === 'vols') {
    return [...st.vols].sort((a, b) => a - b).map((v) => ({ ...base, name: `${label} 第${v}集`, query: `${kw}${edw ? ' ' + edw : ''} ${v}`, volume: v }));
  }
  if (st.mode === 'set') {
    // 整套：電腦端判斷標題像不像整套（全套、套書、1-14、共14冊…），並用作品集數標出缺集
    return [{ ...base, name: `${label} 整套`, query: `${kw}${edw ? ' ' + edw : ''} 漫畫 全套`, set: true }];
  }
  if (!st.cname.trim()) return [];
  return [{ ...base, name: st.cname.trim(), query: st.cquery.trim() || st.cname.trim(),
    must: (st.cmust.trim() ? st.cmust.trim().split(/[\s,，]+/) : base.must) }];
}
function drawComposer(el) {
  const { _st: st, _s: s } = el;
  const owned = new Set([...(s.owned || []), ...(s.ordered || []), ...(s.skip || [])]);   // 已有、已下單、不收的畫淡
  const items = composerItems(el);
  const names = new Set(allSeries().flatMap((x) => (x.watch || []).map((w) => w.name)));
  const dup = items.filter((i) => names.has(i.name)).length;
  const est = estimate(items.length - dup);
  const tracked = new Set((s.watch || []).map((w) => w.volume).filter(Boolean));
  const volsHTML = Array.from({ length: s.total || 0 }, (_, i) => i + 1).map((v) => tracked.has(v)
    ? `<button class="vol num watched" disabled title="已在追蹤">${v}</button>`
    : `<button class="vol num ${st.vols.has(v) ? 'own' : ''}" data-cvol="${v}" ${owned.has(v) ? 'style="opacity:.35"' : ''}>${v}</button>`).join('');
  const b = $('.sheet-body', el); const y = b.scrollTop;
  b.innerHTML = `
    <div class="seg" style="margin-top:4px">${[['vols', '指定集數'], ['set', '整套'], ['custom', '自訂']].map(([k, t]) =>
      `<button data-cmode="${k}" aria-pressed="${st.mode === k}">${t}</button>`).join('')}</div>
    ${st.mode === 'vols' ? `<div class="section"><h4>要找哪幾集<span style="font-weight:500;color:var(--ink-3);font-size:12.5px">淡色＝已有・紅框＝已追蹤</span>
        <button class="act" data-act="cmissing">選全部缺的</button></h4><div class="vols">${volsHTML || '<p class="hint">這部還沒設定集數</p>'}</div>
        ${volsHTML ? '<p class="hint mob-i">長按後拖曳，可一次選一段</p>' : ''}</div>` : ''}
    ${st.mode === 'set' ? `<div class="section"><h4>整套</h4>
        <p class="hint" style="margin-top:0">只收標題像整套在賣的（全套、套書、1-${s.total || 14}、共 ${s.total || 14} 冊…），最低價以整套價比較。${s.total ? `本數不到 ${s.total} 集 8 成的會標「缺集」，不算最低價；` : ''}簡體、影印版、單本任選、光碟周邊會自動排除。</p></div>` : ''}
    ${st.mode === 'custom' ? `<div class="section"><h4>自訂搜尋</h4><div class="fields">
        <div class="field"><label>名稱</label><input data-c="cname" value="${esc(st.cname)}" placeholder="例：角色公式集 二乃"></div>
        <div class="field"><label>搜尋字</label><input data-c="cquery" value="${esc(st.cquery)}" placeholder="丟給各平台的關鍵字"></div>
        <div class="field"><label>必須包含</label><input data-c="cmust" value="${esc(st.cmust)}" placeholder="空白分隔，每個都要出現"></div></div>
        <p class="hint">「必須包含」同一格用 | 隔開代表任一個都可以，例如 <b>五等分|五等份 二乃</b>。</p></div>` : ''}
    <div class="section"><h4>版本</h4><div class="wrapchips">${EDITIONS.map((e) => `<button class="chip" data-ced="${e}" aria-pressed="${st.ed === e}">${e}</button>`).join('')}</div>
      <p class="hint">${st.ed === '一般版' ? '會排除標題有「全彩、完全版、愛藏、典藏」的物件。' : `標題要有「${ED_WORD[st.ed]}」才算。`}</p></div>
    <div class="section"><h4>搜尋條件</h4><div class="fields">
      <div class="field"><label>搜尋用書名</label><input data-c="kw" value="${esc(st.kw)}"></div>
      <div class="field"><label>標題必含</label><input data-c="must" value="${esc(st.must)}" placeholder="例：五等分|五等份"></div>
      <div class="field"><label>價格上限</label><input data-c="max" type="number" inputmode="numeric" value="${esc(st.max)}" placeholder="不限"></div></div>
      <p class="hint">賣家常寫簡稱或錯字，「標題必含」寫短一點、用 | 列出幾種寫法會比較準。</p></div>
    <div class="section"><h4>會新增 ${items.length - dup} 項${dup ? `（${dup} 項已在追蹤）` : ''}</h4>
      <div class="preview">${items.length ? `<ul>${items.slice(0, 8).map((i) => `<li ${names.has(i.name) ? 'style="opacity:.45;text-decoration:line-through"' : ''}>${esc(i.name)}　<span style="color:var(--ink-3)">搜「${esc(i.query)}」</span></li>`).join('')}${items.length > 8 ? `<li>…還有 ${items.length - 8} 項</li>` : ''}</ul>` : '<span style="color:var(--ink-3)">還沒選</span>'}</div>
      <div class="estimate ${est.over ? 'warn' : ''}">⏱ 加入後電腦共追蹤 ${est.total} 項，跑一輪約 ${est.minutes} 分鐘${est.over ? '，超過 3 小時上限，建議少選幾集' : ''}</div></div>`;
  b.scrollTop = y;
  $('[data-act="wsave"]', el).disabled = items.length - dup <= 0;
}
function saveComposer(el) {
  const s = findSeries(el._s.id) || el._s;   // 背景同步可能換掉了物件
  const names = new Set(allSeries().flatMap((x) => (x.watch || []).map((w) => w.name)));
  const items = composerItems(el).filter((i) => !names.has(i.name));
  if (!items.length) return;
  s.watch = s.watch || [];
  const day = nowISO().slice(0, 10);
  for (const it of items) s.watch.push({ id: uid('w-'), ...it, on: true, added: day });
  if (!s.keyword || s.keyword === s.title) s.keyword = el._st.kw.trim() || s.title;
  save(s, `加入行情搜尋 ${items.length} 項`);
  closeTop();
  setTimeout(() => { refreshOpenSheet(); render(); toast(`已加入 ${items.length} 項，電腦下次排程會搜尋`); }, 50);
}

/* ------------------------------------------------------------ 封面挑選（Bangumi） */
async function bgmSearch(keyword) {
  const r = await fetch('https://api.bgm.tv/v0/search/subjects?limit=12', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keyword, filter: { type: [1] } }) });
  if (!r.ok) throw new Error('封面搜尋失敗');
  const j = await r.json();
  return (j.data || []).filter((d) => d.images?.large).map((d) => ({ id: d.id, name: d.name_cn || d.name, sub: d.name, img: d.images.large }));
}
function openCoverPicker(s, onPick) {
  const el = openSheet({ title: '換封面', tall: true, kind: 'cover', body: `
    <label class="searchbox" style="margin-top:4px">${I.search}<input id="cq" type="search" value="${esc(s.keyword || s.title)}" enterkeyhint="search"></label>
    <label class="btn ghost block" style="cursor:pointer;margin-top:10px">${I.plus}上傳自己的圖片／拍照<input type="file" id="cfile" accept="image/*" hidden></label>
    <p class="hint">上傳的圖會自動縮小存進收藏資料；下面是 Bangumi 番組計劃的搜尋結果，可以改用日文原名搜。</p>
    <div class="cands" id="cands" style="margin-top:12px"></div>
    <div class="section"><h4>或貼圖片網址</h4><div class="row" style="display:flex;gap:8px"><input class="input" id="curl" placeholder="https://…jpg"><button class="btn" data-act="curl">使用</button></div></div>
    ${s.cover ? '<div class="section"><button class="btn danger block" data-act="cnone">移除封面</button></div>' : ''}` });
  el._pick = onPick;
  const run = async () => {
    const box = $('#cands', el); box.innerHTML = '<p class="hint">搜尋中…</p>';
    try {
      const list = await bgmSearch($('#cq', el).value.trim());
      box.innerHTML = list.length ? list.map((c) => `<button class="cand" data-cimg="${esc(c.img)}"><div class="cover"><img src="${esc(c.img)}" alt="" loading="lazy" referrerpolicy="no-referrer"></div><span>${esc(c.name)}</span></button>`).join('')
        : '<p class="hint">找不到，換個名字試試（日文原名通常最準）。</p>';
    } catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; }
  };
  $('#cq', el).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); run(); } });
  $('#cfile', el).addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { el._pick(await shrinkCover(f)); closeTop(); } catch (err) { toast(err.message); }
    e.target.value = '';
  });
  run();
}
// 上傳的封面縮到最多 320×480 的 JPEG data URL，直接存在 library.json（資料 repo 是私人的，圖放那裡網頁讀不到）
async function shrinkCover(file, maxW = 320, maxH = 480) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  try { img.src = url; await img.decode(); } catch { throw new Error('讀不到這張圖片，換 JPG 或 PNG 試試'); } finally { URL.revokeObjectURL(url); }
  const k = Math.min(1, maxW / img.naturalWidth, maxH / img.naturalHeight);
  const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
  // 大照片一次縮太多會鋸齒（Safari 不吃 imageSmoothingQuality），先每次減半
  let src = img, sw = img.naturalWidth, sh = img.naturalHeight;
  while (sw / 2 >= w * 1.5) {
    const c = document.createElement('canvas'); c.width = Math.round(sw / 2); c.height = Math.round(sh / 2);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height); src = c; sw = c.width; sh = c.height;
  }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);   // 透明 PNG 轉 JPEG 才不會變黑底
  g.imageSmoothingQuality = 'high'; g.drawImage(src, 0, 0, w, h);
  return c.toDataURL('image/jpeg', 0.8);
}

/* ------------------------------------------------------------ 新增作品 */
function openAdd() {
  const st = { title: '', total: '', edition: '一般版', status: 'want', finished: false, cover: null };
  const el = openSheet({ title: '新增漫畫', tall: true, kind: 'add',
    foot: '<button class="btn grow" data-act="close">取消</button><button class="btn primary grow" data-act="addsave" disabled>新增</button>',
    body: `<div class="fields" style="margin-top:4px">
      <div class="field"><label>書名</label><input data-a="title" placeholder="例：葬送的芙莉蓮" enterkeyhint="search"></div>
      <div class="field"><label>出版集數</label><input data-a="total" type="number" inputmode="numeric" placeholder="例：14"></div>
      <div class="field"><label>版本</label><select data-a="edition">${EDITIONS.map((e) => `<option>${e}</option>`).join('')}</select></div>
      <div class="field"><label>狀態</label><select data-a="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === 'want' ? 'selected' : ''}>${v.t}</option>`).join('')}</select></div>
      <div class="field"><label>是否完結</label><select data-a="finished"><option value="0">連載中</option><option value="1">已完結</option></select></div>
    </div>
    <div class="section"><h4>封面<span style="font-weight:500;color:var(--ink-3);font-size:12.5px">打完書名會自動找</span></h4><div class="cands" id="acands"><p class="hint">輸入書名後選一張</p></div></div>` });
  el._st = st;
  let t;
  $('[data-a="title"]', el).addEventListener('input', (e) => {
    st.title = e.target.value; $('[data-act="addsave"]', el).disabled = !st.title.trim();
    clearTimeout(t); t = setTimeout(async () => {
      const q = st.title.trim(); if (!q) return;
      const box = $('#acands', el); box.innerHTML = '<p class="hint">搜尋中…</p>';
      try {
        const list = await bgmSearch(q);
        box.innerHTML = list.length ? list.slice(0, 9).map((c) => `<button class="cand" data-aimg="${esc(c.img)}" aria-pressed="${st.cover === c.img}"><div class="cover"><img src="${esc(c.img)}" alt="" loading="lazy" referrerpolicy="no-referrer"></div><span>${esc(c.name)}</span></button>`).join('') : '<p class="hint">找不到封面，之後可以在作品頁再換。</p>';
      } catch { box.innerHTML = '<p class="hint">封面搜尋失敗，之後可以再換。</p>'; }
    }, 600);
  });
  setTimeout(() => $('[data-a="title"]', el)?.focus(), 350);
}
function saveAdd(el) {
  const st = el._st; const title = st.title.trim(); if (!title) return;
  const total = parseInt(st.total, 10) || 0; const t = nowISO();
  const s = { id: uid(), title, keyword: title, edition: st.edition, editions: [st.edition], status: st.status, finished: st.finished,
    total, owned: st.status === 'done' ? Array.from({ length: total }, (_, i) => i + 1) : [], listPrice: null, spent: null, note: '',
    buyDate: null, created: t.slice(0, 10), updated: t, cover: st.cover, watch: [] };
  S.lib.series.unshift(s); save(s, '新增');
  S.filter = 'all'; S.q = ''; store.set(LS.filter, 'all');
  closeThen(() => { render(); openSeries(s.id); });
}

/* ------------------------------------------------------------ 事件 */
/* ---- 分頁切換：記在瀏覽紀錄裡，每個分頁各自記住捲到哪 */
function showTab(t) {
  S.scroll[S.tab] = scrollY;
  S.tab = t;
  if (t === 'prices' && S.prices?.updated) store.set(LS.seen, S.prices.updated);
  document.body.classList.remove('hide-top');
  lastY = S.scroll[t] || 0;
  render(); scrollTo({ top: lastY });
}
function goTab(t) {
  if (navPending) return;
  if (t === S.tab) { scrollTo({ top: 0, behavior: 'smooth' }); return; }
  const st = history.state || {};
  if (t === 'shelf' && st.d > 0) { navPending = true; history.back(); return; }   // popstate 會切回書櫃
  if (S.tab === 'shelf') history.pushState({ tab: t, d: 1 }, '');
  else history.replaceState({ tab: t, d: st.d || 0 }, '');
  showTab(t);
}

let noClickUntil = 0;   // 長按觸發後，放開手指時不要再當成一次點擊
document.addEventListener('click', (e) => {
  if (Date.now() < noClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
  const t = e.target;
  const tab = t.closest('[data-tab]');
  if (tab) { goTab(tab.dataset.tab); return; }
  const open = t.closest('[data-open]');
  if (open && !t.closest('.sheet')) { openSeries(open.dataset.open); return; }
  if (open && t.closest('.sheet')) { return; }
  const bko = t.closest('[data-book]');
  if (bko && !t.closest('.sheet')) { const s = findSeries(bko.dataset.book); if (s) openBook(s, toKey(bko.dataset.key)); return; }
  const f = t.closest('[data-filter]');
  if (f) { S.filter = f.dataset.filter; store.set(LS.filter, S.filter); render(); return; }
  const sk = t.closest('[data-sortk]');
  if (sk) { S.sort = sk.dataset.sortk; store.set(LS.sort, S.sort); render(); return; }
  const ps = t.closest('[data-psrc]');
  if (ps) { S.psrc = ps.dataset.psrc; render(); return; }
  if (t.closest('[data-act="toastact"]')) { const tt = $('#toast'); const run = tt._run; tt._run = null; tt.classList.remove('on'); run?.(); return; }
  const th = t.closest('[data-theme-set]');
  if (th) { store.set(LS.theme, th.dataset.themeSet); applyTheme(); render(); return; }
  const bs = t.closest('[data-badge-set]');
  if (bs) { setBadgeMode(bs.dataset.badgeSet); return; }

  const sheet = t.closest('.sheet');
  const act = t.closest('[data-act]')?.dataset.act;
  // ---- 作品詳細
  if (sheet?.dataset.kind === 'series') {
    const s = findSeries(sheet.dataset.id); if (!s) return;
    if (act === 'sprev' || act === 'snext') { stepSeries(sheet, act === 'snext' ? 1 : -1); return; }
    if (act === 'nextvol') { markNext(s); return; }
    if (act === 'arrive') { arrive(s); return; }
    if (act === 'addbuy') { openBuyEditor(s); return; }
    if (act === 'buyfill') { const u = unrecorded(s); openBuyEditor(s, null, { vols: u.vols, xs: u.xs, date: '' }); return; }
    const bv = t.closest('[data-bview]');
    if (bv) { S.buyView = bv.dataset.bview; refreshOpenSheet(); return; }
    const bb = t.closest('[data-bid]');
    if (bb) { openBuyEditor(s, bb.dataset.bid); return; }
    const vr = t.closest('[data-vrow]');
    if (vr) { openBook(s, toKey(vr.dataset.vrow)); return; }
    const br = t.closest('[data-brush]');
    if (br) { S.brush = br.dataset.brush; sheet.querySelectorAll('[data-brush]').forEach((b) => b.setAttribute('aria-pressed', b === br)); return; }
    const vol = t.closest('[data-vol]');
    if (vol) {
      // 用上方選的「已收集／已下單」標記；點到已經是那個狀態的集 → 改回未收集
      // Shift＋點：從上一次點的那集到這集，全部設成同一個新狀態
      const v = +vol.dataset.vol; const brush = S.brush || 'own';
      const target = volState(s, v) === brush ? 'none' : brush;
      const from = e.shiftKey && sheet._lastVol ? Math.min(sheet._lastVol, s.total || v) : v;   // 集數調少後不能補回超出的集
      const [a, b] = [Math.min(from, v), Math.max(from, v)];
      setVols(s, a, b, target);
      sheet._lastVol = v;
      autoStatus(s); save(s, a === b ? `第${v}集${STATE_T[target]}` : `第${a}–${b}集${STATE_T[target]}`);
      if (navigator.vibrate) navigator.vibrate(8);
      refreshOpenSheet(); render();
      if (a !== b) toast(`第 ${a}–${b} 集設為${STATE_T[target]}`);
      return;
    }
    const ex = t.closest('[data-extra]');
    if (ex) {
      const x = s.extras[+ex.dataset.extra]; const k = ex.dataset.xs;
      if (!x || xState(x) === k) return;
      x.owned = k === 'own'; x.ordered = k === 'ord';
      save(s, `${x.name}${STATE_T[k]}`); refreshOpenSheet(); render(); return;
    }
    if (act === 'total') {
      const before = snap(s); const n0 = (s.owned || []).length + (s.ordered || []).length;
      s.total = Math.max(0, (s.total || 0) + +t.closest('[data-act]').dataset.d); s.owned = (s.owned || []).filter((v) => v <= s.total);
      s.ordered = (s.ordered || []).filter((v) => v <= s.total);
      if (s.skip) { s.skip = s.skip.filter((v) => v <= s.total); if (!s.skip.length) delete s.skip; }
      autoStatus(s); save(s, '集數'); refreshOpenSheet(); render();
      if (s.owned.length + s.ordered.length < n0) undoable(`第 ${s.total + 1} 集的收藏／下單紀錄已移除`, before);   // 減集數會吃掉已收紀錄
      return;
    }
    if (act === 'allvol') { const before = snap(s); const sk = new Set(s.skip || []); for (let v = 1; v <= s.total; v++) if (!sk.has(v)) setVols(s, v, v, 'own'); autoStatus(s); save(s, '全部已收'); refreshOpenSheet(); render(); undoable('已全部設為已收集', before); return; }
    if (act === 'novol') { const before = snap(s); s.owned = []; s.ordered = []; autoStatus(s); save(s, '清除集數'); refreshOpenSheet(); render(); undoable('已清除所有已收集／已下單', before); return; }
    if (act === 'addwatch') { openWatchComposer(s); return; }
    if (act === 'cover') { openCoverPicker(s, (url) => { s.cover = url; save(s, '換封面'); refreshOpenSheet(); render(); }); return; }
    if (act === 'wtoggle' || act === 'wdel') {
      const w = s.watch.find((x) => x.id === t.closest('[data-wid]').dataset.wid);
      const before = snap(s);
      if (act === 'wtoggle') { w.on = !w.on; save(s, `${w.on ? '開啟' : '暫停'}搜尋 ${w.name}`); }
      else { s.watch = s.watch.filter((x) => x !== w); save(s, `移除搜尋 ${w.name}`); }
      refreshOpenSheet(); render();
      if (act === 'wdel') undoable(`已移除「${w.name}」`, before);
      return;
    }
    if (act === 'delseries') {   // 不再跳確認框：刪了可以按提示列的「復原」
      const before = snap(s); const idx = S.lib.series.indexOf(s);
      S.lib.deleted = { ...(S.lib.deleted || {}), [s.id]: nowISO() };
      S.lib.series = S.lib.series.filter((x) => x !== s); S.msgs.add(`刪除 ${s.title}`); save(null);
      closeTop(); render(); undoable(`已刪除「${before.title}」`, before, idx); return;
    }
  }
  // ---- 單本書
  if (sheet?.dataset.kind === 'book') {
    const s = findSeries(sheet.dataset.id); if (!s) return;
    const key = toKey(sheet.dataset.key);
    if (act === 'bkprev' || act === 'bknext') {
      const ks = bookKeyList(s); const i = ks.findIndex((k) => String(k) === String(key));
      sheet.dataset.key = String(ks[(i + (act === 'bknext' ? 1 : -1) + ks.length) % ks.length]); $('.sheet-body', sheet).scrollTop = 0; drawBook(sheet); return;
    }
    if (act === 'bkbuy') {
      const b = volBuyMap(s).get(key);
      if (b) openBuyEditor(s, b.id, { focus: b.per ? key : null });
      else openBuyEditor(s, null, typeof key === 'number' ? { vols: [key] } : { xs: [key.slice(2)] });
      return;
    }
    const cd = t.closest('[data-cond]');
    if (cd) { setBook(s, key, 'cond', bookOf(s, key)?.cond === +cd.dataset.cond ? null : +cd.dataset.cond); drawBook(sheet); refreshOpenSheet(); render(); return; }
  }
  // ---- 記一筆／編輯購買
  if (sheet?.dataset.kind === 'buy') {
    const st = sheet._st; const s = sheet._s;
    const bv = t.closest('[data-bvol]');
    if (bv) {
      const v = +bv.dataset.bvol; const on = !st.vols.has(v);
      const from = e.shiftKey && sheet._lastC ? sheet._lastC : v;
      for (let x = Math.min(from, v); x <= Math.max(from, v); x++) on ? st.vols.add(x) : st.vols.delete(x);
      sheet._lastC = v; drawBuy(sheet); return;
    }
    const bx = t.closest('[data-bx]');
    if (bx) { const n = bx.dataset.bx; st.xs.has(n) ? st.xs.delete(n) : st.xs.add(n); drawBuy(sheet); return; }
    const bm = t.closest('[data-bmode]');
    if (bm) {
      const m = bm.dataset.bmode; if (m === st.mode) return;
      const keys = [...st.vols].sort((a, b) => a - b).map(String).concat([...st.xs].map((x) => 'x:' + x));
      if (m === 'per' && st.cost !== '' && st.cost != null && keys.length && keys.every((k) => st.per[k] == null || st.per[k] === '')) {
        // 總價先平均分下去（餘數放第一本），合計不變，再一本本改
        const c = Math.round(Number(st.cost)); const each = Math.floor(c / keys.length);
        keys.forEach((k, i) => { st.per[k] = each + (i === 0 ? c - each * keys.length : 0); });
      }
      if (m === 'total') { const c = buySum(st); if (c != null) st.cost = c; }
      st.mode = m; drawBuy(sheet); return;
    }
    if (act === 'bpick') { st.pick = true; drawBuy(sheet); return; }
    if (act === 'ball') { for (let v = 1; v <= (s.total || 0); v++) st.vols.add(v); drawBuy(sheet); return; }
    if (act === 'bnone') { st.vols.clear(); st.xs.clear(); drawBuy(sheet); return; }
    if (act === 'bunrec') { const u = unrecorded(s); u.vols.forEach((v) => st.vols.add(v)); u.xs.forEach((x) => st.xs.add(x)); if (!u.vols.length && !u.xs.length) toast('已收的都有紀錄了'); drawBuy(sheet); return; }
    if (act === 'bfill') {
      const p = $('[data-b="fill"]', sheet).value; if (p === '') { toast('先輸入價錢'); return; }
      [...st.vols].map(String).concat([...st.xs].map((x) => 'x:' + x)).forEach((k) => { st.per[k] = Number(p); }); drawBuy(sheet); return;
    }
    if (act === 'buysave') { saveBuy(sheet); return; }
    if (act === 'buydel') {
      const s2 = findSeries(sheet.dataset.id); if (!s2) return;
      const before = snap(s2);
      s2.buys = buysOf(s2).filter((b) => b.id !== sheet.dataset.bid); syncBuys(s2); save(s2, '刪除購買紀錄');
      closeTop(); refreshOpenSheet(); render(); undoable('已刪除這筆購買紀錄', before); return;
    }
  }
  // ---- 明細頁
  const lyc = t.closest('[data-ly]');
  if (lyc) { S.ly = lyc.dataset.ly; render(); return; }
  if (act === 'lview') { S.lview = S.lview === 'vol' ? 'batch' : 'vol'; render(); return; }
  if (act === 'csv') { exportCSV(); return; }
  // ---- 書櫃長按的快速動作
  if (sheet?.dataset.kind === 'quick') {
    const s = findSeries(sheet.dataset.id);
    if (s && act === 'qnext') { markNext(s); closeTop(); return; }
    if (s && act === 'qarrive') { arrive(s); closeTop(); return; }
    if (s && act === 'qbuy') { closeThen(() => openBuyEditor(s)); return; }
    if (s && (act === 'qopen' || act === 'qwatch')) {
      closeThen(() => (act === 'qopen' ? openSeries(s.id) : openWatchComposer(s))); return;
    }
  }
  // ---- 行情搜尋編輯器
  if (sheet?.dataset.kind === 'watch') {
    const st = sheet._st;
    const m = t.closest('[data-cmode]'); if (m) { st.mode = m.dataset.cmode; drawComposer(sheet); return; }
    const cv = t.closest('[data-cvol]');
    if (cv) {
      const v = +cv.dataset.cvol; const on = !st.vols.has(v);
      const from = e.shiftKey && sheet._lastC ? sheet._lastC : v;
      const tracked = new Set((sheet._s.watch || []).map((w) => w.volume).filter(Boolean));
      for (let x = Math.min(from, v); x <= Math.max(from, v); x++) if (!tracked.has(x)) on ? st.vols.add(x) : st.vols.delete(x);
      sheet._lastC = v; drawComposer(sheet); return;
    }
    const ce = t.closest('[data-ced]'); if (ce) { st.ed = ce.dataset.ced; drawComposer(sheet); return; }
    if (act === 'cmissing') { const owned = new Set([...(sheet._s.owned || []), ...(sheet._s.ordered || []), ...(sheet._s.skip || [])]); st.vols = new Set(Array.from({ length: sheet._s.total || 0 }, (_, i) => i + 1).filter((v) => !owned.has(v))); drawComposer(sheet); return; }
    if (act === 'wsave') { saveComposer(sheet); return; }
  }
  // ---- 封面
  if (sheet?.dataset.kind === 'cover') {
    const c = t.closest('[data-cimg]');
    if (c) { sheet._pick(c.dataset.cimg); closeTop(); return; }
    if (act === 'curl') { const u = $('#curl', sheet).value.trim(); if (/^https?:\/\//.test(u)) { sheet._pick(u); closeTop(); } else toast('請貼 http 開頭的網址'); return; }
    if (act === 'cnone') { sheet._pick(null); closeTop(); return; }
  }
  // ---- 新增
  if (sheet?.dataset.kind === 'add') {
    const c = t.closest('[data-aimg]');
    if (c) { sheet._st.cover = sheet._st.cover === c.dataset.aimg ? null : c.dataset.aimg; sheet.querySelectorAll('[data-aimg]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.aimg === sheet._st.cover)); return; }
    if (act === 'addsave') { saveAdd(sheet); return; }
  }
  if (act === 'close') { closeTop(); return; }
  if (act === 'pexpand') { t.closest('[data-pitem]').classList.toggle('open'); return; }
  if (act === 'add' || t.closest('#fab')) { if (S.lib) openAdd(); return; }
  if (act === 'view') { e.preventDefault(); S.view = S.view === 'list' ? 'grid' : 'list'; store.set(LS.view, S.view); render(); return; }
  if (act === 'sync') { S.dirty ? push() : pull(); return; }
  if (act === 'install') { doInstall(); return; }
  if (act === 'installtip-x') { store.set(LS.installTip, 1); refreshBanner(); toast('之後可以在「設定」安裝'); return; }
  if (act === 'reload') { location.reload(); return; }
  if (act === 'checkupd') { checkUpdate(); return; }
  if (act === 'persist') { checkStorage(true).then(() => toast(PWA.persisted ? '已啟用資料保護' : '瀏覽器沒有同意，之後常用或安裝成 App 後再試')); return; }
  if (act === 'pull') { pull().then(() => toast(S.sync === 'ok' ? '已同步' : S.syncMsg)); return; }
  if (act === 'savetoken') { saveToken(); return; }
  if (act === 'clearq') { S.q = ''; S.filter = 'all'; store.set(LS.filter, 'all'); render(); return; }
  if (act === 'tokshow') {
    const i = $('#tok'); const show = i.type === 'password'; i.type = show ? 'text' : 'password';
    const b = t.closest('[data-act]'); b.textContent = show ? '隱藏' : '顯示'; b.setAttribute('aria-label', show ? '隱藏 token' : '顯示 token'); return;
  }
  if (act === 'tokpaste') {
    if (!navigator.clipboard?.readText) { toast('這個瀏覽器不能直接讀剪貼簿，請長按輸入框貼上'); return; }
    navigator.clipboard.readText().then((x) => { $('#tok').value = x.trim(); toast('已貼上，按「儲存並測試」'); })
      .catch(() => toast('沒有剪貼簿權限，請長按輸入框貼上'));
    return;
  }
  if (act === 'export') {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(S.lib, null, 1)], { type: 'application/json' }));
    a.download = `漫畫櫃備份-${nowISO().slice(0, 10)}.json`; a.click(); return;
  }
  if (act === 'forget') {
    if (!confirm('清除這台裝置的 token 和快取？（GitHub 上的資料不受影響）')) return;
    [LS.token, LS.lib, LS.sha, LS.dirty, LS.prices, LS.seen].forEach(store.del);
    Object.assign(S, { token: '', lib: null, sha: null, dirty: false, prices: null }); setSync('idle', '未連線'); render(); return;
  }
});
$('#sync').addEventListener('click', () => (S.dirty ? push() : pull()));

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'q') { S.q = t.value; $('#gridwrap').innerHTML = gridHTML(); return; }
  if (t.id === 'lq') { S.lq = t.value; $('#ledgerwrap').innerHTML = ledgerBody(); return; }
  const sheet = t.closest('.sheet');
  if (sheet?.dataset.kind === 'buy' && (t.dataset.b || t.dataset.bp)) {
    const st = sheet._st;
    if (t.dataset.bp) st.per[t.dataset.bp] = t.value;
    else if (t.dataset.b === 'mark') st.mark = t.checked;
    else if (t.dataset.b !== 'fill') st[t.dataset.b] = t.value;
    const sum = $('.bsum', sheet); if (sum) sum.innerHTML = buySumText(st);
    return;
  }
  if (sheet?.dataset.kind === 'watch' && t.dataset.c) { sheet._st[t.dataset.c] = t.value; clearTimeout(sheet._t); sheet._t = setTimeout(() => updateComposerPreview(sheet), 250); }
  if (sheet?.dataset.kind === 'add' && t.dataset.a && t.dataset.a !== 'title') sheet._st[t.dataset.a] = t.dataset.a === 'finished' ? t.value === '1' : t.value;
});
function updateComposerPreview(sheet) {
  // 重畫但保留正在打字的輸入框焦點
  const a = document.activeElement; const key = a?.dataset?.c; const pos = a?.selectionStart;
  drawComposer(sheet);
  if (key) { const n = $(`[data-c="${key}"]`, sheet); n.focus(); try { n.setSelectionRange(pos, pos); } catch { /* number */ } }
}
// 鍵盤：/ 搜尋、Esc 關抽屜（打字中先離開輸入框）、←→ 換上一部／下一部
document.addEventListener('keydown', (e) => {
  const typing = e.target.closest?.('input,textarea,select,[contenteditable="true"]');
  if (e.key === 'Escape') {
    if (typing) { e.target.blur(); return; }
    if (sheets.length) { e.preventDefault(); closeTop(); }
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[role="button"][data-open]')) { e.preventDefault(); e.target.click(); return; }
  if (e.key === '/' && !sheets.length && S.tab === 'shelf') { const q = $('#q'); if (q) { e.preventDefault(); q.focus(); q.select(); } return; }
  const top = topSheet();
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && top?.dataset.kind === 'series') { e.preventDefault(); stepSeries(top, e.key === 'ArrowRight' ? 1 : -1); }
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && top?.dataset.kind === 'book') { e.preventDefault(); $(`[data-act="${e.key === 'ArrowRight' ? 'bknext' : 'bkprev'}"]`, top).click(); }
});
// Shift＋點集數時不要順便反白一堆文字
document.addEventListener('mousedown', (e) => { if (e.shiftKey && e.target.closest('[data-vol],[data-cvol],[data-bvol]')) e.preventDefault(); });

document.addEventListener('change', (e) => {
  const t = e.target; const sheet = t.closest('.sheet');
  if (t.matches('[data-sortsel]')) { S.sort = t.value; store.set(LS.sort, S.sort); render(); return; }
  if (sheet?.dataset.kind === 'add' && t.dataset.a) { sheet._st[t.dataset.a] = t.dataset.a === 'finished' ? t.value === '1' : t.value; return; }
  if (sheet?.dataset.kind === 'book' && t.dataset.k) {
    const s = findSeries(sheet.dataset.id); if (!s) return;
    const key = toKey(sheet.dataset.key); const k = t.dataset.k; let v = t.value.trim();
    if (k === 'cond') v = v === '' ? null : Math.max(0, Math.min(100, Math.round(Number(v))));
    if (k === 'isbn' && v === bookIsbn(s, key) && !bookOf(s, key)?.isbn) return;   // 相關書原本就有的 ISBN 沒改
    if ((bookOf(s, key)?.[k] ?? (k === 'cond' ? null : '')) === v) return;
    setBook(s, key, k, v);
    if (k === 'cond') drawBook(sheet);
    refreshOpenSheet(); render(); return;
  }
  if (sheet?.dataset.kind !== 'series' || !t.dataset.f) return;
  const s = findSeries(sheet.dataset.id); const k = t.dataset.f; let v = t.value;
  if (k === 'finished') v = v === '1';
  else if (k === 'listPrice' || k === 'spent') v = v === '' ? null : Number(v);
  else if (k === 'title') { v = v.trim(); if (!v) { t.value = s.title; return; } }
  else if (k === 'buyDate') v = v || null;
  if (s[k] === v) return;
  s[k] = v;
  if (k === 'finished') autoStatus(s);
  save(s, { status: '狀態', edition: '版本', finished: '完結', title: '改名', keyword: '搜尋名', listPrice: '定價', spent: '花費', buyDate: '購買日', note: '備註' }[k]);
  if (['status', 'edition', 'finished', 'title'].includes(k)) refreshOpenSheet();
  render();
});

async function saveToken() {
  const tok = $('#tok').value.trim(); const repo = $('#repo').value.trim() || DEFAULT_REPO;
  const line = $('#tokstat');
  if (!tok) { line.textContent = '請貼上 token'; line.className = 'status-line err'; return; }
  S.token = tok; S.repo = repo; store.set(LS.token, tok); store.set(LS.repo, repo);
  line.textContent = '測試中…'; line.className = 'status-line';
  const show = (msg, cls) => { const l = $('#tokstat'); if (l) { l.textContent = msg; l.className = 'status-line ' + cls; } }; // pull() 會重畫設定頁
  try {
    await gh.repoOK();
    await pull();
    show(S.sync === 'ok' ? `連線成功，載入 ${allSeries().length} 部作品` : S.syncMsg, S.sync === 'ok' ? 'ok' : 'err');
    if (S.sync === 'ok') { toast('連線成功'); setTimeout(() => goTab('shelf'), 900); }
  } catch (err) { setSync('err', err.message); show(err.message, 'err'); }
}

/* ------------------------------------------------------------ 外觀、禁止縮放、啟動 */
function applyTheme() {
  const t = store.get(LS.theme, 'auto');
  if (t === 'auto') document.documentElement.removeAttribute('data-theme'); else document.documentElement.dataset.theme = t;
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => { m.content = dark ? '#15161a' : '#f4efe6'; m.removeAttribute('media'); });
}
// iOS Safari 不理 user-scalable=no，雙指縮放要自己擋
document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });

/* ------------------------------------------------------------ 手機手勢 */
// 1) 集數格長按 0.38 秒後拖曳：從按下那集塗到手指所在那集（作品頁＝已收、行情編輯器＝要找的集數）
// 2) 書櫃封面／清單列長按 0.45 秒：快速動作
// 3) 頁面捲在最頂時往下拉：同步
const paint = { active: false };
let press = null;   // 等待長按成立中的那一下
let ptr = null;     // 下拉同步中
const pt = (e) => ({ x: e.touches[0].clientX, y: e.touches[0].clientY });
function volsOf(sheet, attr) { return [...sheet.querySelectorAll(`[data-${attr}]`)]; }
// 作品頁集數：Map(集 → 'own'|'ord')；行情編輯器：Set(要找的集)
function paintBase(sheet, attr) {
  if (attr === 'vol') {
    const s = findSeries(sheet.dataset.id); const m = new Map();
    (s?.skip || []).forEach((v) => m.set(v, 'skip')); orderedVols(s || {}).forEach((v) => m.set(v, 'ord')); (s?.owned || []).forEach((v) => m.set(v, 'own'));
    return m;
  }
  return new Set(sheet._st.vols);
}
function showPaint() {
  const { sheet, attr, from, to, state, base } = paint;
  const [a, b] = [Math.min(from, to), Math.max(from, to)];
  for (const btn of volsOf(sheet, attr)) {
    const v = +btn.dataset[attr]; const inR = v >= a && v <= b && !btn.disabled;
    if (attr === 'vol') {
      const st = inR ? state : (base.get(v) || 'none');
      btn.classList.toggle('own', st === 'own'); btn.classList.toggle('ord', st === 'ord'); btn.classList.toggle('skip', st === 'skip');
      if (inR) btn.classList.remove('watched');
    } else btn.classList.toggle('own', inR ? state : base.has(v));
    btn.classList.toggle('paint', inR);
  }
}
function commitPaint() {
  const { sheet, attr, from, to, state } = paint;
  const [a, b] = [Math.min(from, to), Math.max(from, to)];
  sheet.querySelector('.vols')?.classList.remove('painting');
  if (attr === 'vol') {
    const s = findSeries(sheet.dataset.id); if (!s) return;
    const before = snap(s);
    setVols(s, a, b, state); sheet._lastVol = to;
    autoStatus(s); save(s, a === b ? `第${a}集${STATE_T[state]}` : `第${a}–${b}集${STATE_T[state]}`);
    refreshOpenSheet(); render();
    if (a !== b) undoable(`第 ${a}–${b} 集設為${STATE_T[state]}`, before);
  } else {
    const st = sheet._st; const tracked = attr === 'cvol' ? new Set((sheet._s.watch || []).map((w) => w.volume).filter(Boolean)) : new Set();
    for (let x = a; x <= b; x++) if (!tracked.has(x)) state ? st.vols.add(x) : st.vols.delete(x);
    sheet._lastC = to; attr === 'bvol' ? drawBuy(sheet) : drawComposer(sheet);
  }
}
function cancelPaint() {   // 被系統打斷：不寫入，畫面還原
  const { sheet, attr } = paint; paint.active = false;
  sheet.querySelector('.vols')?.classList.remove('painting');
  if (attr === 'vol') refreshOpenSheet(); else if (attr === 'bvol') drawBuy(sheet); else drawComposer(sheet);
}
let ptrBusy = false;   // 下拉同步進行中：不要再接受第二次下拉
function drawPtr(dy, cls = '') {
  const el = $('#ptr'); const p = Math.min(dy, 120);
  el.className = 'ptr ' + cls;
  el.style.opacity = Math.min(1, p / 50);
  el.style.transform = `translateY(${p * 0.55 - 44}px) rotate(${p * 2.6}deg)`;
}
const LONG_SLOP = 6;   // 長按等待期間手指移動超過這個距離就當成捲動
document.addEventListener('touchstart', (e) => {
  if (press) { clearTimeout(press.timer); press.card?.classList.remove('pressing'); }
  press = null; ptr = null;
  if (isDesktop() || e.touches.length > 1) return;
  const p0 = pt(e); const t = e.target;
  const vb = t.closest('.sheet [data-vol], .sheet [data-cvol], .sheet [data-bvol]');
  const card = !vb && !sheets.length && t.closest('.card[data-open], .lrow[data-open]');
  if (vb && !vb.disabled) {
    const attr = vb.dataset.vol ? 'vol' : vb.dataset.cvol ? 'cvol' : 'bvol'; const sheet = vb.closest('.sheet');
    const me = press = { ...p0, timer: setTimeout(() => {
      if (press !== me) return; me.timer = null;
      if (!vb.isConnected || topSheet() !== sheet) return;   // 等待中重畫或換了抽屜
      const v = +vb.dataset[attr]; const base = paintBase(sheet, attr);
      const brush = S.brush || 'own';
      const state = attr === 'vol' ? ((base.get(v) || 'none') === brush ? 'none' : brush) : !base.has(v);
      Object.assign(paint, { active: true, sheet, attr, from: v, to: v, state, base });
      sheet.querySelector('.vols')?.classList.add('painting');
      if (navigator.vibrate) navigator.vibrate(15);
      showPaint();
    }, 380) };
  } else if (card) {
    card.classList.add('pressing');
    const me = press = { ...p0, card, timer: setTimeout(() => {
      if (press !== me) return; me.timer = null; card.classList.remove('pressing');
      if (!card.isConnected || sheets.length) return;
      ptr = null;
      noClickUntil = Date.now() + 600;
      if (navigator.vibrate) navigator.vibrate(15);
      openQuick(card.dataset.open);
    }, 450) };
  }
  if (!ptrBusy && !sheets.length && S.token && S.lib && scrollY <= 0 && ['shelf', 'ledger', 'prices'].includes(S.tab) && !t.closest('.chips,input,select')) {
    ptr = { ...p0, dy: 0 };
  }
  if (press || ptr) trackTouch(t, { move: touchMove, end: touchEnd, cancel: touchCancel });
}, { passive: true });
function touchMove(e) {
  if (e.touches.length > 1) return;
  const p = pt(e);
  if (press?.timer && Math.hypot(p.x - press.x, p.y - press.y) > LONG_SLOP) {
    clearTimeout(press.timer); press.card?.classList.remove('pressing'); press = null;
  }
  if (paint.active) {
    e.preventDefault();
    if (!paint.sheet.isConnected) { paint.active = false; return; }
    const hit = document.elementFromPoint(p.x, p.y)?.closest(`[data-${paint.attr}]`);
    if (hit && hit.closest('.sheet') === paint.sheet) {
      const v = +hit.dataset[paint.attr];
      if (v !== paint.to) { paint.to = v; showPaint(); if (navigator.vibrate) navigator.vibrate(4); }
    }
    // 拖到內容區上下邊緣時順便捲動，集數很多時也塗得到
    const body = $('.sheet-body', paint.sheet); const r = body.getBoundingClientRect();
    if (p.y > r.bottom - 48) body.scrollTop += 12; else if (p.y < r.top + 48) body.scrollTop -= 12;
    return;
  }
  if (ptr) {
    const dy = p.y - ptr.y; const dx = p.x - ptr.x;
    if (sheets.length || scrollY > 0 || (ptr.dy === 0 && (dy < 0 || Math.abs(dx) > Math.abs(dy)))) { ptr = null; drawPtr(0, 'back'); return; }
    ptr.dy = Math.max(0, dy); drawPtr(ptr.dy, ptr.dy > 80 ? 'ready' : '');
  }
}
function touchEnd(e) {
  if (press?.timer) { clearTimeout(press.timer); press.card?.classList.remove('pressing'); }
  else if (press?.card) e.preventDefault();   // 長按已經開了快速動作，放開不要再開作品頁
  press = null;
  if (paint.active) {
    e.preventDefault(); paint.active = false; noClickUntil = Date.now() + 500;
    if (paint.sheet.isConnected) commitPaint();
  }
  if (ptr) {
    const ready = ptr.dy > 80 && !sheets.length; ptr = null;
    if (!ready) { drawPtr(0, 'back'); return; }
    ptrBusy = true; drawPtr(80, 'back spin ready');
    (S.dirty ? push() : pull()).finally(() => { ptrBusy = false; drawPtr(0, 'back'); toast(S.sync === 'ok' ? '已同步' : S.syncMsg); });
  }
}
function touchCancel() {
  if (press?.timer) clearTimeout(press.timer);
  press?.card?.classList.remove('pressing'); press = null;
  if (ptr) { ptr = null; drawPtr(0, 'back'); }
  if (paint.active) cancelPaint();
}
// Android 長按會跳出系統選單，書櫃卡片和集數格不要
document.addEventListener('contextmenu', (e) => { if (!isDesktop() && e.target.closest('.card,.lrow,[data-vol],[data-cvol]')) e.preventDefault(); });

/* ------------------------------------------------------------ 捲動：頂部列收合 */
let lastY = 0;
addEventListener('scroll', () => {
  const y = scrollY; $('#top').classList.toggle('scrolled', y > 4);
  if (sheets.length || isDesktop()) { lastY = y; return; }
  const dy = y - lastY;
  if (y < 60 || dy < -6) document.body.classList.remove('hide-top');
  else if (dy > 6 && y > 120 && !document.activeElement?.matches?.('#q')) document.body.classList.add('hide-top');
  if (Math.abs(dy) > 6 || y < 60) lastY = y;
}, { passive: true });

/* ------------------------------------------------------------ 螢幕鍵盤：抽屜貼著可見區域底部，輸入框捲到中間 */
if (window.visualViewport) {
  const vv = window.visualViewport; const root = document.documentElement;
  const fit = () => {
    root.style.setProperty('--kb', `${Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop))}px`);
    root.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
  };
  vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); fit();
}
document.addEventListener('focusin', (e) => {
  const t = e.target;
  if (isDesktop() || !t.matches?.('input:not([type="search"]),textarea') || !t.closest('.sheet')) return;
  setTimeout(() => t.scrollIntoView({ block: 'center', behavior: 'smooth' }), 320);
});

/* ------------------------------------------------------------ PWA：安裝、更新、資料保護、圖示數字、捷徑 */
const APP_VER = new URL(document.currentScript?.src || location.href).searchParams.get('v') || '?';
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iP(hone|od|ad)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const PWA = { prompt: null, update: false, persisted: null, usage: null, reg: null, badge: -1 };
// iOS 沒有安裝 API，只能教他從分享選單加；Android／電腦 Chrome 由網頁自己叫出安裝視窗
const canOfferInstall = () => !isStandalone() && !!(PWA.prompt || isIOS());
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); PWA.prompt = e; refreshPWA(); });
addEventListener('appinstalled', () => { PWA.prompt = null; store.set(LS.installTip, 1); refreshPWA(); toast('已安裝到主畫面'); checkStorage(true); });
function refreshPWA() {
  refreshBanner();
  const c = $('#pwacard'); if (c) c.outerHTML = pwaCardHTML();
}
async function doInstall() {
  if (PWA.prompt) {
    const p = PWA.prompt; PWA.prompt = null;   // 同一個事件只能叫一次
    try { p.prompt(); const r = await p.userChoice; if (r.outcome !== 'accepted') toast('之後可以在「設定」再安裝'); } catch { /* */ }
    refreshPWA(); return;
  }
  if (isIOS()) { iosInstallGuide(); return; }
  toast('請用瀏覽器選單的「安裝應用程式」或「加到主畫面」');
}
function iosInstallGuide() {
  const share = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-3px"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1"/></svg>';
  openSheet({ title: '加到主畫面', kind: 'ios-install', body: `<ol class="howto">
    <li>點 Safari 下方（或網址列旁）的 <b>分享</b> ${share}</li>
    <li>往下滑，選 <b>加入主畫面</b></li>
    <li>右上角按 <b>新增</b>，之後從主畫面的「漫畫櫃」圖示開啟</li></ol>
    <p class="hint">用 Chrome 等其他瀏覽器時，分享按鈕在網址列右邊。裝成 App 後是全螢幕，資料也比較不會被系統清掉。</p>`,
    foot: '<button class="btn primary grow" data-act="close">知道了</button>' });
}
// 新版本：sw.js 換版會立刻接手（skipWaiting），但已經開著的頁面還在跑舊的 JS，提示他重新載入
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  const hadCtrl = !!navigator.serviceWorker.controller;   // 第一次裝 service worker 不算更新
  navigator.serviceWorker.register('sw.js').then((r) => { PWA.reg = r; }).catch(() => {});
  // 問新的 service worker 版本：頁面本身是先抓網路，常常已經是新版，只有版本對不上才提示
  const swVer = (sw) => new Promise((ok) => {
    const ch = new MessageChannel(); ch.port1.onmessage = (e) => ok(e.data); sw.postMessage('ver', [ch.port2]); setTimeout(() => ok(null), 2000);
  });
  navigator.serviceWorker.addEventListener('controllerchange', async () => {
    if (!hadCtrl || PWA.update) return;
    const v = navigator.serviceWorker.controller && await swVer(navigator.serviceWorker.controller);
    if (v === `ms-v${APP_VER}` || PWA.update) return;
    PWA.update = true; refreshPWA();
    toast('有新版本', { label: '更新', run: () => location.reload() });
  });
  let lastCheck = Date.now();
  document.addEventListener('visibilitychange', () => {   // App 常駐背景好幾天：切回來時順便檢查（最多 30 分鐘一次）
    if (document.visibilityState === 'visible' && PWA.reg && Date.now() - lastCheck > 30 * 60000) { lastCheck = Date.now(); PWA.reg.update().catch(() => {}); }
  });
}
async function checkUpdate() {
  if (PWA.update) { location.reload(); return; }
  if (!PWA.reg) { toast('這個網址沒有離線功能（要用 https 開）'); return; }
  toast('檢查中…');
  try { await PWA.reg.update(); } catch { toast('檢查失敗，可能沒有網路'); return; }
  if (PWA.reg.installing || PWA.reg.waiting) toast('下載新版本中…');
  else if (!PWA.update) toast(`已是最新版本（v${APP_VER}）`);
}
// 資料保護：請瀏覽器把這個網站的資料標成「不要自動清」。Chrome 依使用程度自動決定，不會跳視窗
async function checkStorage(ask) {
  if (!navigator.storage?.persisted) return;
  try {
    PWA.persisted = await navigator.storage.persisted();
    if (!PWA.persisted && ask) PWA.persisted = await navigator.storage.persist();
    PWA.usage = (await navigator.storage.estimate?.())?.usage ?? null;
  } catch { /* */ }
  refreshPWA();
}
// 主畫面圖示上的數字（iPhone：加到主畫面＋允許通知；電腦 Chrome／Edge 安裝後；Android 的 Chrome 目前不支援）
const badgeOK = () => 'setAppBadge' in navigator;
function badgeCount(n = unseenNew()) {
  const m = store.get(LS.badge, 'prices');
  return m === 'prices' ? n : m === 'ordered' ? stats().ordered : 0;
}
function updateBadge(n) {
  if (!badgeOK()) return;
  const c = badgeCount(n); if (c === PWA.badge) return; PWA.badge = c;
  (c ? navigator.setAppBadge(c) : navigator.clearAppBadge()).catch(() => {});
}
async function setBadgeMode(m) {
  store.set(LS.badge, m); PWA.badge = -1;
  if (m !== 'off' && isIOS() && window.Notification && Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch { /* */ }   // iPhone 要允許通知，圖示數字才會出現
  }
  updateBadge(); refreshPWA();
}
function pwaCardHTML() {
  const inst = isStandalone() ? '<span class="okmark">✓ 已用 App 開啟</span>'
    : canOfferInstall() ? '<button class="btn sm primary" data-act="install">安裝到主畫面</button>'
    : '<span>用瀏覽器選單的「安裝」或「加到主畫面」</span>';
  const upd = PWA.update ? '<button class="btn sm primary" data-act="reload">立即更新</button>' : '<button class="btn sm" data-act="checkupd">檢查更新</button>';
  const mb = PWA.usage != null ? `已用 ${(PWA.usage / 1048576).toFixed(1)} MB` : '';
  const prot = PWA.persisted == null ? `<span>這台瀏覽器不支援</span>`
    : PWA.persisted ? '<span class="okmark">✓ 已啟用</span>'
    : '<button class="btn sm" data-act="persist">啟用</button><span>未啟用</span>';
  const bm = store.get(LS.badge, 'prices');
  const needNotif = isIOS() && window.Notification && Notification.permission !== 'granted' && bm !== 'off';
  const bnote = !badgeOK() ? (isIOS() ? '加到主畫面、從圖示開啟後才能用。' : '這台瀏覽器不支援（Android 的 Chrome 目前沒有這個功能）。')
    : needNotif ? '要允許「通知」，數字才會出現在圖示上。' : '開著或最近開過 App 時更新。';
  return `<div class="setcard" id="pwacard">
    <h4>App</h4>
    <div class="kv"><b>安裝</b><div>${inst}</div></div>
    <div class="kv"><b>版本</b><div><span class="num">v${esc(APP_VER)}</span>${upd}</div></div>
    <div class="kv"><b>資料保護</b><div>${prot}${mb ? `<span>${mb}</span>` : ''}</div></div>
    <p class="hint">避免手機空間不足時，瀏覽器把存在這台的收藏和封面快取清掉。</p>
    <div class="kv"><b>圖示數字</b></div>
    <div class="seg">${[['prices', '新行情'], ['ordered', '已下單本數'], ['off', '不顯示']].map(([k, t]) =>
      `<button data-badge-set="${k}" aria-pressed="${bm === k}">${t}</button>`).join('')}</div>
    <p class="hint">${bnote}</p>
  </div>`;
}
// 長按桌面圖示的捷徑（manifest shortcuts）：?go=add／ordered／prices
function applyLaunch(href) {
  const go = new URL(href).searchParams.get('go');
  if (!go || !S.lib) return;
  if (sheets.length) { location.href = href; return; }   // 抽屜開著時直接重開，不去拆抽屜的瀏覽紀錄
  if (go === 'add') openAdd();
  else if (go === 'ordered') { S.filter = 'ordered'; S.q = ''; store.set(LS.filter, 'ordered'); if (S.tab !== 'shelf') goTab('shelf'); render(); }
  else if (go === 'prices') goTab('prices');
}
const launchHref = location.href;
if (location.search) history.replaceState(history.state, '', location.pathname);
// App 已經開著時點捷徑：launch_handler=focus-existing，網址從 launchQueue 送進來（第一次開啟也會送一次，跳過）
if ('launchQueue' in window) {
  let first = true;
  window.launchQueue.setConsumer((p) => { const u = p.targetURL; const skip = first && u === launchHref; first = false; if (u && !skip) applyLaunch(u); });
}

applyTheme();
if (!S.token && !S.lib) S.tab = 'settings';
{
  const hs = history.state;
  if (hs?.sheet) { navPending = true; history.back(); }   // 抽屜不會跟著重開，這筆紀錄已經沒用
  else {
    if (hs?.tab && (S.lib || S.token)) S.tab = hs.tab;
    history.replaceState({ tab: S.tab, d: hs?.d || 0 }, '');
  }
}
if (S.token && !S.lib) { S.sync = 'busy'; S.syncMsg = '同步中'; }   // 先畫骨架，pull() 完成後再換成書櫃
render();
if (S.token) { S.lastPull = Date.now(); pull({ quiet: true }); }
applyLaunch(launchHref);
checkStorage(isStandalone());
