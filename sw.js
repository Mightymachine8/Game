const VERSION = '2.6';     // must match APP_VERSION in index.html
const CACHE = 'games-v2';  // must match CACHE_NAME in index.html
const bc = new BroadcastChannel('games-sync');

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
      .then(dropStaleWorkerCopy)
      .then(() => self.clients.claim())
  );
});

// Older workers could save a copy of sw.js itself, which would hide new versions from the update check
async function dropStaleWorkerCopy() {
  try {
    const c = await caches.open(CACHE);
    for (const r of await c.keys()) {
      if (new URL(r.url).pathname.endsWith('/sw.js')) await c.delete(r);
    }
  } catch (err) {}
}

// ---------- Serving files ----------
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.endsWith('/sw.js')) return;   // always straight from the network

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

  // The online list (which games may use the internet)
  if (d.type === 'online-list' && Array.isArray(d.online)) {
    e.waitUntil(saveAllowed(d.online));
  }

  // "Clear saved games": delete every saved game file (the launcher and the online list are kept)
  if (d.type === 'clear-saved') {
    e.waitUntil(clearSaved());
  }

  // Play was pressed: download just that one game (and the files it needs)
  if (d.type === 'fetch-game' && typeof d.game === 'string' && typeof d.base === 'string') {
    e.waitUntil(fetchGame(d.game, d.base));
  }
});

// ---------- Clear saved games ----------
async function clearSaved() {
  let n = 0;
  try {
    const cache = await caches.open(CACHE);
    for (const r of await cache.keys()) {
      try {
        if (new URL(r.url).pathname.includes('/offline/')) { await cache.delete(r); n++; }
      } catch (err) {}
    }
  } catch (err) {}
  bc.postMessage({ type: 'cleared', count: n });
}

// ---------- Download one game when Play is pressed ----------
const inFlight = new Map();   // game -> promise, so pressing Play twice does not download twice

function fetchGame(name, base) {
  if (inFlight.has(name)) return inFlight.get(name);
  const p = doFetchGame(name, base).finally(() => inFlight.delete(name));
  inFlight.set(name, p);
  return p;
}

async function doFetchGame(name, base) {
  const result = { type: 'fetched', name: name, ok: false, missing: false, already: false, bytes: 0 };
  try {
    // Only download from this site, and only a plain game name (no folders)
    if (new URL(base).origin !== location.origin || /[\/\\]/.test(name)) throw new Error('bad request');
    const cache = await caches.open(CACHE);
    const scopePath = new URL(self.registration.scope).pathname;
    const key = cleanKey(base + encodeURIComponent(name) + '.html');
    // A "fully saved" marker is written only after the game and all its files are saved
    const marker = new URL('__saved/' + encodeURIComponent(name), base).href;

    if ((await cache.match(marker)) && (await cache.match(key))) {
      // Already saved completely: download nothing
      result.ok = true;
      result.already = true;
    } else {
      const ctx = { bytes: 0, done: 0, found: 0, failed: 0, rootStatus: 0, onProgress: null };
      ctx.onProgress = () => bc.postMessage({
        type: 'fetch-progress', name: name, done: ctx.done, found: ctx.found, bytes: ctx.bytes
      });
      // The game page itself is saved LAST, so an interrupted download is never mistaken for a finished one.
      // Files that were already saved are skipped, so a retry only fetches what is missing.
      await grab(cache, key, new Set(), 0, scopePath, ctx, true);
      if (ctx.rootStatus === 404) result.missing = true;
      else result.ok = !!(await cache.match(key));
      if (result.ok) await cache.put(marker, new Response('1'));
      result.bytes = ctx.bytes;
    }
  } catch (err) {}
  bc.postMessage(result);
}

// Save a file, then save the files it references (scripts, images, css, audio...)
async function grab(cache, url, seen, depth, scopePath, ctx, defer) {
  const key = cleanKey(url);
  if (seen.has(key) || seen.size > 400) return true;
  seen.add(key);
  ctx.found++;
  if (ctx.onProgress) ctx.onProgress();
  try {
    return await grabOne(cache, key, seen, depth, scopePath, ctx, defer);
  } finally {
    ctx.done++;
    if (ctx.onProgress) ctx.onProgress();
  }
}

async function grabOne(cache, key, seen, depth, scopePath, ctx, defer) {
  let res = await cache.match(key);
  let pending = null;
  let noLen = false;
  if (!res) {
    try {
      const r = await fetch(key);
      if (depth === 0) ctx.rootStatus = r.status;
      if (!r.ok) return false;
      const len = parseInt(r.headers.get('content-length') || '0', 10);
      if (len) ctx.bytes += len; else noLen = true;
      if (defer) pending = r.clone(); else await cache.put(key, r.clone());
      res = r;
    } catch (err) {
      ctx.failed++;          // the connection dropped: this game is not completely saved
      return false;
    }
  }

  let ok = true;
  const type = res.headers.get('content-type') || '';
  if (depth < 4 && /html|css|javascript|ecmascript/i.test(type)) {
    let text = null;
    try { text = await res.text(); } catch (err) {}
    if (text !== null) {
      if (noLen) ctx.bytes += text.length;
      const refs = findRefs(text, key, scopePath);
      await Promise.all(refs.map(r => grab(cache, r, seen, depth + 1, scopePath, ctx, false).catch(() => false)));
    }
  }
  // Save the game page itself only if every file arrived (otherwise it would look finished)
  if (pending && !(depth === 0 && ctx.failed)) await cache.put(key, pending);
  return ok;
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
