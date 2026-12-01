/* 漫畫櫃 — 零建置純 JS。
   資料：私人 repo 的 library.json（收藏）＋ prices.json（電腦端搜尋結果，唯讀），透過 GitHub Contents API 讀寫。
   本機 localStorage 先顯示快取，再背景同步；同時改到時以「每部作品的 updated 時間」較新者為準。 */
'use strict';

const DEFAULT_REPO = 'johnnyjong823/manga-shelf-data';
const LS = { token: 'ms.token', repo: 'ms.repo', lib: 'ms.lib', sha: 'ms.sha', dirty: 'ms.dirty', prices: 'ms.prices',
  theme: 'ms.theme', sort: 'ms.sort', seen: 'ms.pricesSeen' };
const STATUS = {
  partial: { t: '收集中', badge: '收集中' }, ongoing: { t: '連載追新', badge: '追新' }, done: { t: '已收齊', badge: '' },
  want: { t: '想買', badge: '' }, rare: { t: '想買・稀少', badge: '稀少' },
};
const FILTERS = [
  ['all', '全部'], ['collecting', '收集中'], ['done', '已收齊'], ['want', '想買'], ['rare', '稀少'], ['watching', '追蹤行情'],
];
const SORTS = { recent: '最近更新', name: '書名', progress: '完成度', missing: '快收齊' };
const EDITIONS = ['一般版', '全彩版', '完全版', '愛藏版', '典藏版'];
const ED_WORD = { 全彩版: '全彩', 完全版: '完全版', 愛藏版: '愛藏', 典藏版: '典藏' };
const SOURCES = { ruten: '露天', yahoo: 'Yahoo', carousell: '旋轉', shopee: '蝦皮', fb_market: 'FB 市集', fb_groups: 'FB 社團', books: '博客來', kingstone: '金石堂' };
const MIN_PER_ITEM = 2.2;     // 電腦端每一項大約要搜幾分鐘（docs/README.md 實測）
const RUN_LIMIT_MIN = 170;    // 排程上限 3 小時，留點餘裕
const RUN_HOURS = [0, 6, 12, 18];

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 私密模式 */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* */ } },
};

const S = {
  lib: store.get(LS.lib, null), sha: store.get(LS.sha, null), dirty: store.get(LS.dirty, false), rev: 0,
  prices: store.get(LS.prices, null), token: store.get(LS.token, ''), repo: store.get(LS.repo, DEFAULT_REPO),
  tab: 'shelf', q: '', filter: 'all', sort: store.get(LS.sort, 'recent'), sync: 'idle', syncMsg: '未連線', msgs: new Set(),
};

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

const I = {
  shelf: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 4h4v16H4zM10 4h4v16h-4zM16.2 5.2l3.8-1 3 15.4-3.8 1z" transform="translate(-1.5 0)"/></svg>',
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
};

function hue(str) { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function coverHTML(s, cls = '') {
  const ph = `<div class="ph" style="background:hsl(${hue(s.title)} 42% 38%)">${esc(s.title.slice(0, 14))}</div>`;
  const img = s.cover ? `<img src="${esc(s.cover)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-ph>` : '';
  return `<div class="cover ${cls}">${ph}${img}`;   // 呼叫端自己補 </div>，方便加徽章
}
// 封面載入失敗就露出底下的色塊
document.addEventListener('error', (e) => { if (e.target.matches?.('img[data-ph]')) e.target.remove(); }, true);

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 2200);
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
    if (!quiet) refreshOpenSheet();
  } catch (e) { setSync('err', e.message || '同步失敗'); }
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
window.addEventListener('online', () => S.dirty && push());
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
  return { works: ss.length, vols, spent, watching, done: ss.filter((s) => s.status === 'done').length };
}
function filterCount(f) { return allSeries().filter((s) => passFilter(s, f)).length; }
function passFilter(s, f) {
  switch (f) {
    case 'collecting': return s.status === 'partial' || s.status === 'ongoing';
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
  if (q) list = list.filter((s) => [s.title, s.keyword, s.note, s.subtitle].some((x) => (x || '').toLowerCase().includes(q)));
  const ratio = (s) => (s.total ? ownedCount(s) / s.total : 0);
  const cmp = {
    recent: (a, b) => (b.updated || '').localeCompare(a.updated || ''),
    name: (a, b) => a.title.localeCompare(b.title, 'zh-Hant'),
    progress: (a, b) => ratio(b) - ratio(a) || a.title.localeCompare(b.title, 'zh-Hant'),
    missing: (a, b) => {   // 有買、還沒齊、缺最少的排前面
      const m = (s) => { const o = ownedCount(s); return o && s.total > o ? s.total - o : 1e4 + (o ? 0 : 1); };
      return m(a) - m(b) || a.title.localeCompare(b.title, 'zh-Hant');
    },
  }[S.sort];
  return list.sort(cmp);
}

/* ------------------------------------------------------------ 主畫面 */
function render() {
  renderNav();
  const v = $('#view');
  if (S.tab === 'shelf') v.innerHTML = shelfHTML();
  else if (S.tab === 'prices') v.innerHTML = pricesHTML();
  else v.innerHTML = settingsHTML();
  $('#fab').hidden = S.tab !== 'shelf' || !S.lib;
}
function unseenNew() {
  if (!S.prices?.items) return 0;
  if (store.get(LS.seen, '') === S.prices.updated) return 0;
  return Object.values(S.prices.items).reduce((a, p) => a + (p.new || 0), 0);
}
function renderNav() {
  const tabs = [['shelf', '書櫃', I.shelf], ['prices', '行情', I.chart], ['settings', '設定', I.gear]];
  const n = unseenNew();
  $('#tabbar').innerHTML = tabs.map(([k, t, ic]) =>
    `<button class="tab" data-tab="${k}" ${S.tab === k ? 'aria-current="page"' : ''}>${ic}<span>${t}</span>${k === 'prices' && n ? `<span class="dot">${n}</span>` : ''}</button>`).join('');
  const st = stats();
  $('#side').innerHTML = `
    <div class="brand"><span class="stamp">漫</span>漫畫櫃</div>
    <button class="sync" data-s="${S.sync}" data-act="sync"><i></i><span>${esc(S.syncMsg)}</span></button>
    <nav>${tabs.map(([k, t, ic]) => `<button data-tab="${k}" ${S.tab === k ? 'aria-current="page"' : ''}>${ic}${t}${k === 'prices' && n ? `<span class="dot">${n}</span>` : ''}</button>`).join('')}</nav>
    ${S.lib ? `<div class="side-stats">
      <div><b class="num">${st.works}</b><span>部作品</span></div>
      <div><b class="num">${st.vols.toLocaleString()}</b><span>本已收</span></div>
      <div><b class="num">${money(st.spent)}</b><span>累計花費</span></div>
      <div><b class="num">${st.watching}</b><span>項追蹤行情</span></div></div>` : ''}
    ${S.lib ? `<button class="btn primary block add" data-act="add">${I.plus}新增漫畫</button>` : ''}`;
  document.querySelectorAll('.sync').forEach((el) => { el.dataset.s = S.sync; el.querySelector('span').textContent = S.syncMsg; });
}

function onboardHTML() {
  return `<div class="onboard"><div class="stamp-big">漫</div><h3>連結你的漫畫資料</h3>
    <p>收藏清單存在你自己的私人 GitHub repo。<br>第一次使用要在這台裝置貼上一次存取 token。</p>
    <button class="btn primary" data-tab="settings">前往設定</button></div>`;
}

function shelfHTML() {
  if (!S.lib) return `<h1 class="page-title">我的書櫃</h1>${onboardHTML()}`;
  const st = stats();
  return `
    <div class="stats">
      <div class="stat"><b class="num">${st.works}</b><span>部作品</span></div>
      <div class="stat"><b class="num">${st.vols.toLocaleString()}<small>本</small></b><span>已收藏</span></div>
      <div class="stat"><b class="num">${money(st.spent)}</b><span>累計花費</span></div>
    </div>
    <h1 class="page-title desk">我的書櫃</h1>
    <div class="tools">
      <label class="searchbox">${I.search}<input id="q" type="search" placeholder="搜尋書名、備註" value="${esc(S.q)}" autocomplete="off" enterkeyhint="search">
        <button class="sort" data-act="sort">${I.sort}${SORTS[S.sort]}</button></label>
      <div class="chips" role="toolbar">${FILTERS.map(([k, t]) =>
        `<button class="chip" data-filter="${k}" aria-pressed="${S.filter === k}">${t}<em class="num">${filterCount(k)}</em></button>`).join('')}</div>
    </div>
    <div id="gridwrap">${gridHTML()}</div>`;
}
function gridHTML() {
  const list = visibleSeries();
  const cards = list.map((s, i) => {
    const own = ownedCount(s); const pct = s.total ? Math.min(100, Math.round((own / s.total) * 100)) : 0;
    const badge = STATUS[s.status]?.badge;
    const aw = activeWatch(s);
    let pin = '';
    if (aw.length) {
      const lows = aw.map((w) => priceOf(w.name)?.low?.price).filter((x) => x != null);
      const hot = aw.some((w) => priceOf(w.name)?.new);
      pin = `<span class="watchpin ${hot ? 'hot' : ''}">${lows.length ? money(Math.min(...lows)) : `${I.mag}${aw.length}`}</span>`;
    }
    return `<button class="card" data-open="${s.id}" style="animation-delay:${Math.min(i, 18) * 18}ms">
      ${coverHTML(s)}${badge ? `<span class="badge ${s.status}">${badge}</span>` : ''}${pin}</div>
      <div class="t">${esc(s.title)}${s.subtitle ? ` <small>${esc(s.subtitle)}</small>` : ''}</div>
      <div class="prog"><div class="bar ${pct === 100 ? 'full' : ''}"><i style="width:${pct}%"></i></div><span class="num">${own}/${s.total || '?'}</span></div>
    </button>`;
  }).join('');
  return list.length ? `<div class="grid">${cards}</div>` : `<div class="empty"><b>📭</b>沒有符合的漫畫</div>`;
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
  if (!S.lib) return `<h1 class="page-title">行情追蹤</h1>${onboardHTML()}`;
  const P = S.prices; const est = estimate();
  const groups = allSeries().filter((s) => activeWatch(s).length)
    .map((s) => ({ s, items: activeWatch(s), hot: activeWatch(s).some((w) => priceOf(w.name)?.new) }))
    .sort((a, b) => (b.hot - a.hot) || a.s.title.localeCompare(b.s.title, 'zh-Hant'));
  const errs = P?.errors && Object.keys(P.errors).length ? `<div class="errs">⚠ 上次沒搜成功：${Object.keys(P.errors).map((k) => SOURCES[k] || k).join('、')}</div>` : '';
  const head = `<div class="runcard">
      <div class="r1"><b class="num">${est.total}</b><span>項在電腦上追蹤</span></div>
      <div class="r2">上次搜尋 ${P?.updated ? fmtTime(P.updated) : '還沒有結果'}　・　下次 ${fmtTime(nextRun().toISOString())}<br>
        跑一輪約 ${est.minutes} 分鐘${est.over ? '（超過 3 小時上限，建議關掉一些）' : ''}</div>${errs}</div>`;
  if (!groups.length) {
    return `<h1 class="page-title">行情追蹤</h1><p class="page-sub">電腦每天 0／6／12／18 點搜尋二手價</p>${head}
      <div class="empty"><b>🔍</b>還沒有追蹤任何一本。<br>到書櫃點一部作品，按「加入行情搜尋」。</div>`;
  }
  const body = groups.map(({ s, items }) => `
    <section class="pgroup">
      <div class="pgroup-h" data-open="${s.id}">${coverHTML(s)}</div><b>${esc(s.title)}</b><small>${items.length} 項</small></div>
      ${items.map((w) => priceItemHTML(w)).join('')}
    </section>`).join('');
  return `<h1 class="page-title">行情追蹤</h1><p class="page-sub">電腦每天 0／6／12／18 點搜尋露天、蝦皮、Yahoo、旋轉、FB；點一項看在售清單</p>${head}<div class="prices-wrap">${body}</div>`;
}
function priceItemHTML(w) {
  const p = priceOf(w.name);
  const right = !p ? '<small>等電腦下一次搜尋</small>'
    : p.low ? `<b class="num">${money(p.low.price)}</b><small>${SOURCES[p.low.source] || p.low.source}・${p.count} 筆在售</small>`
    : `<small>${p.count ? `${p.count} 筆，價格要看貼文` : '目前沒有在售'}</small>`;
  const rows = (p?.list || []).map((r) => `<a class="prow" href="${esc(r.url)}" target="_blank" rel="noopener">
      <span class="src">${SOURCES[r.source] || r.source}</span><span class="tt">${esc(r.title)}${r.new ? '<span class="tag new">新</span>' : ''}${r.bundle ? '<span class="tag">多本</span>' : ''}</span>
      <span class="pp num">${r.price == null ? '詢價' : (r.guess ? '約' : '') + money(r.price)}</span></a>`).join('');
  const refs = p?.ref ? Object.entries(p.ref).map(([k, r]) => `<a class="prow" href="${esc(r.url)}" target="_blank" rel="noopener"><span class="src">新書</span><span class="tt">${SOURCES[k] || k}${r.note ? `（${esc(r.note)}）` : ''}</span><span class="pp num">${money(r.price)}</span></a>`).join('') : '';
  return `<div class="pitem" data-pitem>
    <button class="pitem-h" data-act="pexpand"><span class="n">${esc(w.name)}${p?.new ? `<span class="tag new">新 ${p.new}</span>` : ''}<small>搜尋「${esc(w.query)}」${w.max_price ? `・上限 ${money(w.max_price)}` : ''}</small></span>
      <span class="p">${right}</span>${rows || refs ? I.chev : ''}</button>
    ${rows || refs ? `<div class="plist">${rows}${refs}</div>` : ''}</div>`;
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
    <div class="row"><input class="input" id="tok" type="password" placeholder="github_pat_…" value="${esc(S.token)}" autocomplete="off" spellcheck="false"></div>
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
  <div class="setcard">
    <h4>外觀</h4>
    <div class="seg" style="margin-top:8px">${[['auto', '跟系統'], ['light', '淺色'], ['dark', '深色']].map(([k, t]) =>
      `<button data-theme-set="${k}" aria-pressed="${theme === k}">${t}</button>`).join('')}</div>
  </div>
  <div class="setcard">
    <h4>行情搜尋怎麼運作</h4>
    <p style="margin:0">在作品頁按「加入行情搜尋」→ 存到 GitHub → 家裡電腦每天 0／6／12／18 點排程開始前先讀這份清單，搜完把最低價寫回來，顯示在「行情」頁。電腦沒開機那次就跳過。</p>
  </div></div></div>`;
}

/* ------------------------------------------------------------ 抽屜（底部 sheet／桌面右側） */
const sheets = [];
function openSheet({ title, body, foot = '', tall = false, kind = '', data = {} }) {
  const scrim = document.createElement('div'); scrim.className = 'scrim';
  const el = document.createElement('section'); el.className = 'sheet' + (tall ? ' tall' : ''); el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
  el.dataset.kind = kind; Object.assign(el.dataset, data);
  el.innerHTML = `<div class="grab"></div><div class="sheet-head"><h3>${title}</h3><button class="iconbtn" data-act="close" aria-label="關閉">${I.close}</button></div>
    <div class="sheet-body">${body}</div>${foot ? `<div class="sheet-foot">${foot}</div>` : ''}`;
  $('#layers').append(scrim, el);
  scrim.addEventListener('click', () => closeTop());
  requestAnimationFrame(() => requestAnimationFrame(() => { scrim.classList.add('on'); el.classList.add('on'); }));
  sheets.push({ el, scrim });
  history.pushState({ sheet: sheets.length }, '');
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
window.addEventListener('popstate', () => { if (sheets.length) removeTop(); });
function enableDrag(el) {
  let y0 = null; let dy = 0;
  const zone = (t) => t.closest('.grab,.sheet-head') && !t.closest('button');
  el.addEventListener('touchstart', (e) => { if (isDesktop() || !zone(e.target)) return; y0 = e.touches[0].clientY; dy = 0; el.style.transition = 'none'; }, { passive: true });
  el.addEventListener('touchmove', (e) => { if (y0 == null) return; dy = Math.max(0, e.touches[0].clientY - y0); el.style.transform = `translateY(${dy}px)`; }, { passive: true });
  el.addEventListener('touchend', () => {
    if (y0 == null) return; y0 = null; el.style.transition = ''; el.style.transform = '';
    if (dy > 90) closeTop();
  });
}
function topSheet() { return sheets[sheets.length - 1]?.el; }
function refreshOpenSheet() {
  for (const { el } of sheets) {
    if (el.dataset.kind === 'series') {
      const s = findSeries(el.dataset.id);
      if (!s) continue;
      const b = $('.sheet-body', el); const y = b.scrollTop; b.innerHTML = seriesBody(s); b.scrollTop = y;
    }
  }
}
const findSeries = (id) => allSeries().find((s) => s.id === id);

/* ------------------------------------------------------------ 作品詳細 */
function openSeries(id) {
  const s = findSeries(id); if (!s) return;
  openSheet({ title: '', body: seriesBody(s), tall: true, kind: 'series', data: { id } });
}
function seriesBody(s) {
  const own = ownedCount(s); const owned = new Set(s.owned || []);
  const watchedVols = new Set((s.watch || []).filter((w) => w.on && w.volume).map((w) => w.volume));
  const vols = Array.from({ length: s.total || 0 }, (_, i) => i + 1).map((v) =>
    `<button class="vol num ${owned.has(v) ? 'own' : ''} ${!owned.has(v) && watchedVols.has(v) ? 'watched' : ''}" data-vol="${v}" aria-pressed="${owned.has(v)}">${v}</button>`).join('');
  const st = STATUS[s.status] || STATUS.want;
  const watches = (s.watch || []).map((w) => {
    const p = priceOf(w.name);
    const price = !w.on ? '已暫停' : !p ? '等電腦下一次搜尋' : p.low ? `最低 <b class="num">${money(p.low.price)}</b>・${SOURCES[p.low.source] || ''}・${p.count} 筆在售` : (p.count ? `${p.count} 筆在售` : '目前沒有在售');
    return `<div class="watch ${w.on ? '' : 'off'}" data-wid="${w.id}">
      <div class="w-main"><div class="w-name">${esc(w.name)}</div><div class="w-q">搜「${esc(w.query)}」${w.max_price ? `・上限 ${money(w.max_price)}` : ''}</div><div class="w-price">${price}</div></div>
      <button class="switch" role="switch" aria-checked="${!!w.on}" data-act="wtoggle" aria-label="開關"></button>
      <button class="xbtn" data-act="wdel" aria-label="刪除">${I.x}</button></div>`;
  }).join('');
  const extras = s.extras?.length ? `<div class="section"><h4>其他相關書</h4><div class="fields extras">${s.extras.map((x, i) =>
    `<button class="x" data-extra="${i}"><span class="tick ${x.owned ? 'on' : ''}">${I.check}</span><span>${esc(x.name)}<br><small>${[x.isbn && 'ISBN ' + x.isbn, x.date, x.price && money(x.price)].filter(Boolean).map(esc).join('・')}</small></span></button>`).join('')}</div></div>` : '';
  const log = s.log?.length ? `<div class="section"><h4>購買紀錄</h4><ul class="log">${s.log.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>` : '';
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
      <div class="big-prog"><b class="num">${own}</b>/ ${s.total || '?'} 集</div>
    </div>
  </div>

  <div class="section">
    <h4>集數<span style="font-weight:500;color:var(--ink-3);font-size:12.5px">點一下切換有沒有</span>
      <span class="act" style="margin-left:auto"></span>
      <span class="stepper"><button data-act="total" data-d="-1" aria-label="減少">−</button><span class="num">${s.total || 0}</span><button data-act="total" data-d="1" aria-label="增加">＋</button></span></h4>
    ${s.total ? `<div class="vols">${vols}</div>
      <div class="legend"><span><i class="own"></i>已收</span><span><i></i>還沒有</span><span><i class="w"></i>追蹤中</span>
        <span style="margin-left:auto;gap:12px"><button class="act" data-act="allvol" style="color:var(--accent);font-weight:700">全部有</button><button data-act="novol" style="color:var(--ink-3);font-weight:700">清除</button></span></div>`
      : '<p class="hint">先用右上角＋設定出版集數。</p>'}
  </div>

  <div class="section">
    <h4>電腦行情搜尋<button class="act" data-act="addwatch">＋ 加入行情搜尋</button></h4>
    ${watches || '<p class="hint" style="margin-top:0">還沒有追蹤。加入後，家裡電腦每天 0／6／12／18 點會去露天、蝦皮、Yahoo、旋轉、FB 搜尋這本的二手價。</p>'}
  </div>

  <div class="section"><h4>資料</h4>
    <div class="fields">
      <div class="field"><label>書名</label><input data-f="title" value="${esc(s.title)}"></div>
      <div class="field"><label>搜尋用名稱</label><input data-f="keyword" value="${esc(s.keyword || '')}" placeholder="${esc(s.title)}"></div>
      <div class="field"><label>全套定價</label><input data-f="listPrice" type="number" inputmode="numeric" value="${s.listPrice ?? ''}" placeholder="—"></div>
      <div class="field"><label>已花費</label><input data-f="spent" type="number" inputmode="numeric" value="${s.spent ?? ''}" placeholder="—"></div>
      <div class="field"><label>購買日</label><input data-f="buyDate" type="date" value="${esc(s.buyDate || '')}"></div>
      <div class="field col"><label>備註</label><textarea data-f="note" rows="2" placeholder="在哪買、缺哪集…">${esc(s.note || '')}</textarea></div>
    </div>
  </div>
  ${extras}${log}
  <div class="section" style="margin-top:28px;display:flex;justify-content:space-between;align-items:center">
    <span class="hint" style="margin:0">更新於 ${fmtTime(s.updated)}</span>
    <button class="btn danger" data-act="delseries">刪除這部</button>
  </div>`;
}
function autoStatus(s) {
  const own = ownedCount(s);
  if (s.total && own >= s.total) { if (['partial', 'want', 'rare', 'ongoing', 'done'].includes(s.status)) s.status = s.finished ? 'done' : 'ongoing'; }
  else if (own > 0 && ['want', 'rare', 'done'].includes(s.status)) s.status = 'partial';
  else if (own === 0 && s.status === 'partial') s.status = 'want';
}

/* ------------------------------------------------------------ 加入行情搜尋 */
function openWatchComposer(s) {
  const owned = new Set(s.owned || []);
  const watched = new Set((s.watch || []).map((w) => w.volume).filter(Boolean));
  const missing = Array.from({ length: s.total || 0 }, (_, i) => i + 1).filter((v) => !owned.has(v) && !watched.has(v));
  const st = { mode: s.total ? 'vols' : 'set', ed: s.edition || '一般版', vols: new Set(missing.slice(0, 6)), kw: s.keyword || s.title,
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
    return [{ ...base, name: `${label} 整套`, query: `${kw}${edw ? ' ' + edw : ''} 全套`, must: [...base.must, '全套|套書|全集|整套|1-|1~'] }];
  }
  if (!st.cname.trim()) return [];
  return [{ ...base, name: st.cname.trim(), query: st.cquery.trim() || st.cname.trim(),
    must: (st.cmust.trim() ? st.cmust.trim().split(/[\s,，]+/) : base.must) }];
}
function drawComposer(el) {
  const { _st: st, _s: s } = el;
  const owned = new Set(s.owned || []);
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
        <button class="act" data-act="cmissing">選全部缺的</button></h4><div class="vols">${volsHTML || '<p class="hint">這部還沒設定集數</p>'}</div></div>` : ''}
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
    <p class="hint">資料來自 Bangumi 番組計劃，可以改用日文原名搜。</p>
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
  run();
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
  closeTop();
  setTimeout(() => { S.filter = 'all'; S.q = ''; render(); openSeries(s.id); }, 340);
}

/* ------------------------------------------------------------ 事件 */
document.addEventListener('click', (e) => {
  const t = e.target;
  const tab = t.closest('[data-tab]');
  if (tab) { S.tab = tab.dataset.tab; if (S.tab === 'prices' && S.prices?.updated) store.set(LS.seen, S.prices.updated); render(); scrollTo({ top: 0 }); return; }
  const open = t.closest('[data-open]');
  if (open && !t.closest('.sheet')) { openSeries(open.dataset.open); return; }
  if (open && t.closest('.sheet')) { return; }
  const f = t.closest('[data-filter]');
  if (f) { S.filter = f.dataset.filter; render(); return; }
  const th = t.closest('[data-theme-set]');
  if (th) { store.set(LS.theme, th.dataset.themeSet); applyTheme(); render(); return; }

  const sheet = t.closest('.sheet');
  const act = t.closest('[data-act]')?.dataset.act;
  // ---- 作品詳細
  if (sheet?.dataset.kind === 'series') {
    const s = findSeries(sheet.dataset.id); if (!s) return;
    const vol = t.closest('[data-vol]');
    if (vol) {
      const v = +vol.dataset.vol; const set = new Set(s.owned || []);
      set.has(v) ? set.delete(v) : set.add(v);
      s.owned = [...set].sort((a, b) => a - b); autoStatus(s); save(s, `第${v}集`);
      if (navigator.vibrate) navigator.vibrate(8);
      refreshOpenSheet(); render(); return;
    }
    const ex = t.closest('[data-extra]');
    if (ex) { const x = s.extras[+ex.dataset.extra]; x.owned = !x.owned; save(s, x.name); refreshOpenSheet(); return; }
    if (act === 'total') { s.total = Math.max(0, (s.total || 0) + +t.closest('[data-act]').dataset.d); s.owned = (s.owned || []).filter((v) => v <= s.total); autoStatus(s); save(s, '集數'); refreshOpenSheet(); render(); return; }
    if (act === 'allvol') { s.owned = Array.from({ length: s.total }, (_, i) => i + 1); autoStatus(s); save(s, '全部已收'); refreshOpenSheet(); render(); return; }
    if (act === 'novol') { if (!confirm('清除所有已收集數？')) return; s.owned = []; autoStatus(s); save(s, '清除集數'); refreshOpenSheet(); render(); return; }
    if (act === 'addwatch') { openWatchComposer(s); return; }
    if (act === 'cover') { openCoverPicker(s, (url) => { s.cover = url; save(s, '換封面'); refreshOpenSheet(); render(); }); return; }
    if (act === 'wtoggle' || act === 'wdel') {
      const w = s.watch.find((x) => x.id === t.closest('[data-wid]').dataset.wid);
      if (act === 'wtoggle') { w.on = !w.on; save(s, `${w.on ? '開啟' : '暫停'}搜尋 ${w.name}`); }
      else { if (!confirm(`不再搜尋「${w.name}」？`)) return; s.watch = s.watch.filter((x) => x !== w); save(s, `移除搜尋 ${w.name}`); }
      refreshOpenSheet(); render(); return;
    }
    if (act === 'delseries') {
      if (!confirm(`確定刪除「${s.title}」？`)) return;
      S.lib.deleted = { ...(S.lib.deleted || {}), [s.id]: nowISO() };
      S.lib.series = S.lib.series.filter((x) => x !== s); S.msgs.add(`刪除 ${s.title}`); save(null);
      closeTop(); render(); toast('已刪除'); return;
    }
  }
  // ---- 行情搜尋編輯器
  if (sheet?.dataset.kind === 'watch') {
    const st = sheet._st;
    const m = t.closest('[data-cmode]'); if (m) { st.mode = m.dataset.cmode; drawComposer(sheet); return; }
    const cv = t.closest('[data-cvol]'); if (cv) { const v = +cv.dataset.cvol; st.vols.has(v) ? st.vols.delete(v) : st.vols.add(v); drawComposer(sheet); return; }
    const ce = t.closest('[data-ced]'); if (ce) { st.ed = ce.dataset.ced; drawComposer(sheet); return; }
    if (act === 'cmissing') { const owned = new Set(sheet._s.owned || []); st.vols = new Set(Array.from({ length: sheet._s.total || 0 }, (_, i) => i + 1).filter((v) => !owned.has(v))); drawComposer(sheet); return; }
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
  if (act === 'sort') { const ks = Object.keys(SORTS); S.sort = ks[(ks.indexOf(S.sort) + 1) % ks.length]; store.set(LS.sort, S.sort); render(); return; }
  if (act === 'sync') { S.dirty ? push() : pull(); return; }
  if (act === 'pull') { pull().then(() => toast(S.sync === 'ok' ? '已同步' : S.syncMsg)); return; }
  if (act === 'savetoken') { saveToken(); return; }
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
  const sheet = t.closest('.sheet');
  if (sheet?.dataset.kind === 'watch' && t.dataset.c) { sheet._st[t.dataset.c] = t.value; clearTimeout(sheet._t); sheet._t = setTimeout(() => updateComposerPreview(sheet), 250); }
  if (sheet?.dataset.kind === 'add' && t.dataset.a && t.dataset.a !== 'title') sheet._st[t.dataset.a] = t.dataset.a === 'finished' ? t.value === '1' : t.value;
});
function updateComposerPreview(sheet) {
  // 重畫但保留正在打字的輸入框焦點
  const a = document.activeElement; const key = a?.dataset?.c; const pos = a?.selectionStart;
  drawComposer(sheet);
  if (key) { const n = $(`[data-c="${key}"]`, sheet); n.focus(); try { n.setSelectionRange(pos, pos); } catch { /* number */ } }
}
document.addEventListener('change', (e) => {
  const t = e.target; const sheet = t.closest('.sheet');
  if (sheet?.dataset.kind === 'add' && t.dataset.a) { sheet._st[t.dataset.a] = t.dataset.a === 'finished' ? t.value === '1' : t.value; return; }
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
    if (S.sync === 'ok') { toast('連線成功'); setTimeout(() => { S.tab = 'shelf'; render(); }, 900); }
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
addEventListener('scroll', () => $('#top').classList.toggle('scrolled', scrollY > 4), { passive: true });

applyTheme();
if (!S.token && !S.lib) S.tab = 'settings';
render();
if (S.token) { S.lastPull = Date.now(); pull({ quiet: true }); }
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
