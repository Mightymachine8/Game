const VERSION = '2.3';     // must match APP_VERSION in index.html
const CACHE = 'games-v2';  // must match CACHE_NAME in index.html
const bc = new BroadcastChannel('games-sync');
let syncing = false;
let lastProgress = null;

// ---------- Internet access list ----------
// The game library sends the list (ONLINE_ALLOWED in index.html). It is saved so it survives restarts.
// Until a list arrives, every game is blocked from the internet.
const LIST_KEY = new URL('__online-list', self.registration.scope).href;
const NO_NET_CSP = "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; form-action 'self'";
let onlineAllowed = null;

async function getAllowed() {
  if (onlineAllowed) return onlineAllowed;
  try {
    const r = await (await caches.open(CACHE)).match(LIST_KEY);
    onlineAllowed = new Set(r ? await r.json() : []);
  } catch (err) { onlineAllowed = new Set(); }
  return onlineAllowed;
}

async function saveAllowed(list) {
  const clean = list.map(g => String(g).toLowerCase());
  onlineAllowed = new Set(clean);
  try {
    await (await caches.open(CACHE)).put(LIST_KEY, new Response(JSON.stringify(clean),
      { headers: { 'Content-Type': 'application/json' } }));
  } catch (err) {}
}

// "offline/dadish-2.html" -> "dadish-2"
function gameNameOf(url) {
  let rest = url.pathname.slice(url.pathname.indexOf('/offline/') + 9);
  try { rest = decodeURIComponent(rest); } catch (err) {}
  return rest.split('/')[0].replace(/\.html?$/i, '').toLowerCase();
}

// Which game made this request? (null if it is not a game)
async function gameOfClient(id) {
  if (!id) return null;
  try {
    const c = await self.clients.get(id);
    if (!c) return null;
    const u = new URL(c.url);
    return u.pathname.includes('/offline/') ? gameNameOf(u) : null;
  } catch (err) { return null; }
}

// Online-allowed games: go to the internet first so they always get live answers,
// and fall back to the saved copy only when there is no connection
async function onlineFirst(req, url) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res.status === 200 && !req.headers.get('range')) cache.put(cleanKey(url), res.clone()).catch(() => {});
    return res;
  } catch (err) {
    return cacheFirst(req, url);
  }
}

async function serveFile(e, req, url) {
  const game = await gameOfClient(e.clientId);
  if (game && (await getAllowed()).has(game)) return onlineFirst(req, url);
  return cacheFirst(req, url);
}

// Serve a game page; games not on the list get a rule that blocks every outside address
async function serveGamePage(req, url) {
  const allowed = await getAllowed();
  if (allowed.has(gameNameOf(url))) return onlineFirst(req, url);
  const res = await cacheFirst(req, url);
  if (res.status !== 200) return res;
  const headers = new Headers(res.headers);
  headers.set('Content-Security-Policy', NO_NET_CSP);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: headers });
}

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c =>
      Promise.all(['./', 'index.html'].map(u => c.add(u).catch(() => {})))
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// ---------- Serving files ----------
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  // Tiny test page the game library uses to check (and wake) this worker
  if (url.pathname.endsWith('/__sw-ping')) {
    const sent = url.searchParams.get('online');
    let list = null;
    try { list = sent ? JSON.parse(sent) : null; } catch (err) {}
    const ready = Array.isArray(list) ? saveAllowed(list) : Promise.resolve();
    e.respondWith(ready.then(getAllowed).then(list => new Response(
      '<!doctype html><meta charset="utf-8"><title>ok</title>SW ' + VERSION + ' online ' + list.size,
      { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
    )));
    return;
  }

  const inGames = url.pathname.includes('/offline/');
  // The launcher page goes network first so updates arrive.
  // Games and everything they load use the saved copy first.
  const isPage = req.mode === 'navigate' && !inGames;
  const isGamePage = inGames && (req.mode === 'navigate' || req.destination === 'iframe' || req.destination === 'document');
  if (isPage) { e.respondWith(networkFirst(req)); return; }
  if (isGamePage) { e.respondWith(serveGamePage(req, url)); return; }
  e.respondWith(serveFile(e, req, url));
});

function cleanKey(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return u.href;
}

// Find a saved file even if the address is written slightly differently
async function findCached(cache, key) {
  let hit = await cache.match(key, { ignoreSearch: true });
  if (hit) return hit;
  let want = '';
  try { want = decodeURIComponent(new URL(key).pathname); } catch (err) { return null; }
  const keys = await cache.keys();
  for (const r of keys) {
    try {
      if (decodeURIComponent(new URL(r.url).pathname) === want) return await cache.match(r);
    } catch (err) {}
  }
  return null;
}

// Saved copy first; network only if it was never saved
async function cacheFirst(req, url) {
  const cache = await caches.open(CACHE);
  const key = cleanKey(url);
  const range = req.headers.get('range');
  let hit = await findCached(cache, key);

  if (!hit) {
    try {
      const res = await fetch(range ? key : req);
      if (res.status !== 200) return res;
      await cache.put(key, res.clone());
      if (!range) return res;
      hit = await cache.match(key);
    } catch (err) {
      return new Response('Not saved yet and no connection', { status: 504 });
    }
  }
  return range ? sliceResponse(hit, range) : hit;
}

// Needed so audio/video work from saved copies
async function sliceResponse(hit, range) {
  const buf = await hit.arrayBuffer();
  const size = buf.byteLength;
  const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
  let start = m[1] ? parseInt(m[1], 10) : 0;
  let end = m[2] ? parseInt(m[2], 10) : size - 1;
  if (!m[1] && m[2]) { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
  end = Math.min(end, size - 1);
  return new Response(buf.slice(start, end + 1), {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': hit.headers.get('Content-Type') || 'application/octet-stream',
      'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
      'Content-Length': String(end - start + 1)
    }
  });
}

// Launcher page: network first (so updates arrive), saved copy if offline or slow
async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await Promise.race([
      fetch(req),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))
    ]);
    if (res.status === 200) cache.put(req, res.clone());
    return res;
  } catch (err) {
    return (await cache.match(req, { ignoreSearch: true })) ||
           (await cache.match('index.html')) ||
           (await cache.match('./')) ||
           new Response('Offline and not saved yet', { status: 504 });
  }
}

// ---------- Messages from the page ----------
self.addEventListener('message', e => {
  const d = e.data || {};

  if (d.type === 'ping') {
    if (e.ports && e.ports[0]) e.ports[0].postMessage({ version: VERSION });
    return;
  }

  if (d.type === 'sync' && Array.isArray(d.online)) {
    e.waitUntil(saveAllowed(d.online));
  }

  if (d.type === 'sync' && Array.isArray(d.games) && d.base) {
    e.waitUntil(syncAll(d.games, d.base));
  }
});

// ---------- Automatic background download ----------
async function runPool(list, size, fn) {
  const queue = [...list];
  const worker = async () => {
    while (queue.length) {
      const item = queue.shift();
      await fn(item);
    }
  };
  const workers = [];
  for (let i = 0; i < size; i++) workers.push(worker());
  await Promise.all(workers);
}

async function syncAll(games, base) {
  if (syncing) {
    if (lastProgress) bc.postMessage(lastProgress); // a second window joined: send it the latest progress
    return;
  }
  syncing = true;
  lastProgress = null;

  const cache = await caches.open(CACHE);
  const scopePath = new URL(self.registration.scope).pathname;
  const urlOf = n => base + encodeURIComponent(n) + '.html';

  // Split into games that still need downloading and games already saved
  const need = [], have = [];
  for (const n of games) {
    ((await cache.match(cleanKey(urlOf(n)))) ? have : need).push(n);
  }

  const startedAt = Date.now();
  const ctx = { bytes: 0 };
  const total = need.length;
  let done = 0;

  // "saved" tells the game library which games are already on the device
  bc.postMessage({ type: 'start', total: total, cached: have.length, startedAt: startedAt, saved: have });

  try {
    // 1) New games first, so the progress bar and time estimate reflect real downloads
    await runPool(need, 6, async name => {
      let good = false;
      try { good = await grab(cache, urlOf(name), new Set(), 0, scopePath, ctx); } catch (err) {}
      done++;
      bc.postMessage({ type: 'game', name: name, ok: good });
      lastProgress = { type: 'progress', done: done, total: total, bytes: ctx.bytes, startedAt: startedAt };
      bc.postMessage(lastProgress);
    });

    // 2) Quietly make sure already-saved games have all their extra files
    await runPool(have, 6, async name => {
      try { await grab(cache, urlOf(name), new Set(), 0, scopePath, ctx); } catch (err) {}
    });
  } finally {
    syncing = false;
    lastProgress = null;
  }

  // Report exactly which games are saved, so the game library does not have to look in storage itself
  const saved = [];
  for (const n of games) {
    try { if (await cache.match(cleanKey(urlOf(n)))) saved.push(n); } catch (err) {}
  }
  bc.postMessage({
    type: 'done',
    ok: saved.length,
    failed: games.length - saved.length,
    total: games.length,
    bytes: ctx.bytes,
    saved: saved
  });
}

// Save a file, then save the files it references (scripts, images, css, audio...)
async function grab(cache, url, seen, depth, scopePath, ctx) {
  const key = cleanKey(url);
  if (seen.has(key) || seen.size > 400) return true;
  seen.add(key);

  let res = await cache.match(key);
  if (!res) {
    try {
      const r = await fetch(key);
      if (!r.ok) return false;
      const len = parseInt(r.headers.get('content-length') || '0', 10);
      if (len) ctx.bytes += len;
      await cache.put(key, r.clone());
      res = r;
    } catch (err) {
      return false;
    }
  }

  if (depth >= 4) return true;
  const type = res.headers.get('content-type') || '';
  if (!/html|css|javascript|ecmascript/i.test(type)) return true;

  let text = '';
  try { text = await res.text(); } catch (err) { return true; }

  const refs = findRefs(text, key, scopePath);
  await Promise.all(refs.map(r => grab(cache, r, seen, depth + 1, scopePath, ctx).catch(() => false)));
  return true;
}

function findRefs(text, baseUrl, scopePath) {
  const out = new Set();
  const add = raw => {
    if (!raw) return;
    raw = raw.trim();
    if (!raw || /^(data:|blob:|javascript:|mailto:|#)/i.test(raw)) return;
    try {
      const u = new URL(raw, baseUrl);
      if (u.origin !== location.origin || !u.pathname.startsWith(scopePath)) return;
      u.hash = '';
      u.search = '';
      if (u.pathname.endsWith('/')) return;
      out.add(u.href);
    } catch (err) {}
  };
  const patterns = [
    /\bsrc\s*=\s*["']([^"']+)["']/gi,
    /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi,
    /url\(\s*["']?([^"')]+?)["']?\s*\)/gi,
    /@import\s+["']([^"']+)["']/gi,
    /\bfrom\s+["']([^"']+)["']/gi,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gi
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) add(m[1]);
  }
  return [...out];
}
