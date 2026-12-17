// JCER Bus Tracker - zero-dependency Node server (Node 18+).
// Run: ADMIN_KEY=secret node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'admin123';
const SHARED_DRIVER_KEY = process.env.DRIVER_KEY || '';   // optional: one key that works for any route
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);
const load = (name, fallback) => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8')); } catch { return fallback; } };
const save = (name, obj) => {
  const f = path.join(DATA_DIR, name);
  fs.writeFileSync(f + '.tmp', JSON.stringify(obj, null, 2));
  fs.renameSync(f + '.tmp', f);
};

let routes = load('routes.json', null) || JSON.parse(fs.readFileSync(path.join(__dirname, 'routes.json'), 'utf8'));
let drivers = load('drivers.json', []);
let notice = load('notice.json', { text: '', updatedAt: null });
let trips = load('trips.json', []);
save('routes.json', routes);

const live = {};      // routeId -> { active, startedAt, seen, last, driver }
const current = {};   // routeId -> trip record in progress
const clients = {};   // routeId -> Set(res)

// ---------- helpers ----------
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};
const readBody = (req) => new Promise((resolve) => {
  let b = '';
  req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
});
const broadcast = (routeId) => {
  const s = live[routeId];
  const msg = `data: ${JSON.stringify(s ? { active: s.active, startedAt: s.startedAt, last: s.last } : { active: false })}\n\n`;
  (clients[routeId] || []).forEach((r) => r.write(msg));
};
const num = (v, max) => (v === null || v === '' || v === undefined || !Number.isFinite(+v) || Math.abs(+v) > max ? null : +v);
const newId = (p) => p + crypto.randomBytes(4).toString('hex');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// brute-force guard: 20 bad keys per 10 minutes per IP
const fails = new Map();
const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const blocked = (req) => { const f = fails.get(ipOf(req)); return !!f && f.n >= 20 && Date.now() - f.t < 600000; };
const noteFail = (req) => {
  const k = ipOf(req), f = fails.get(k);
  if (!f || Date.now() - f.t > 600000) fails.set(k, { n: 1, t: Date.now() }); else f.n++;
};

function isAdmin(req, res) {
  if (blocked(req)) { send(res, 429, { error: 'Too many wrong keys. Try again in 10 minutes.' }); return false; }
  if (!same(req.headers['x-admin-key'] || '', ADMIN_KEY)) { noteFail(req); send(res, 401, { error: 'Wrong admin key' }); return false; }
  return true;
}

// returns { name } if the key may drive this route, else null
function driverFor(b) {
  if (!routes.some((r) => r.id === b.routeId)) return null;
  const key = String(b.key || '');
  if (!key) return null;
  const d = drivers.find((x) => same(x.key, key));
  if (d) return d.routeId && d.routeId !== b.routeId ? null : { name: d.name };
  if (SHARED_DRIVER_KEY && same(SHARED_DRIVER_KEY, key)) return { name: 'Shared key' };
  return null;
}
function driverAuth(req, res, b) {
  if (blocked(req)) { send(res, 429, { error: 'Too many wrong keys. Try again in 10 minutes.' }); return null; }
  const d = driverFor(b);
  if (!d) { noteFail(req); send(res, 401, { error: 'Wrong driver key or route' }); return null; }
  return d;
}

function endTrip(routeId, reason) {
  const s = live[routeId];
  if (s) { s.active = false; broadcast(routeId); }
  const t = current[routeId];
  if (t) { t.endedAt = Date.now(); t.reason = reason; delete current[routeId]; save('trips.json', trips); }
}

// ---------- validation for admin edits ----------
function cleanRoutes(arr) {
  if (!Array.isArray(arr) || arr.length < 1 || arr.length > 50) return null;
  const ids = new Set();
  return arr.map((r) => {
    let id = typeof r.id === 'string' && /^[a-z0-9_-]{1,20}$/i.test(r.id) ? r.id : newId('r');
    while (ids.has(id)) id += 'x';
    ids.add(id);
    const stops = (Array.isArray(r.stops) ? r.stops : []).slice(0, 60).map((s) => ({
      name: String(s.name || '').trim().slice(0, 80) || 'Stop',
      time: String(s.time || '').trim().slice(0, 10),
      lat: num(s.lat, 90), lng: num(s.lng, 180),
    }));
    return { id, name: String(r.name || '').trim().slice(0, 60) || 'Route', bus: String(r.bus || '').trim().slice(0, 20), stops };
  });
}
function cleanDrivers(arr) {
  if (!Array.isArray(arr) || arr.length > 200) return { error: 'Bad driver list' };
  const keys = new Set(), ids = new Set(), out = [];
  for (const d of arr) {
    const name = String(d.name || '').trim().slice(0, 60);
    if (!name) return { error: 'Every driver needs a name' };
    const key = String(d.key || '').trim() || crypto.randomBytes(4).toString('hex');
    if (key.length < 6 || key.length > 40) return { error: `Key for ${name} must be 6 to 40 characters` };
    if (keys.has(key)) return { error: `Two drivers share the key ${key}` };
    keys.add(key);
    let id = typeof d.id === 'string' && /^[a-z0-9_-]{1,20}$/i.test(d.id) ? d.id : newId('d');
    while (ids.has(id)) id += 'x';
    ids.add(id);
    out.push({ id, name, phone: String(d.phone || '').trim().slice(0, 20), key,
      routeId: routes.some((r) => r.id === d.routeId) ? d.routeId : null });
  }
  return { drivers: out };
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const M = req.method;

  // ---------- public (students) ----------
  if (p === '/api/routes' && M === 'GET') return send(res, 200, routes);
  if (p === '/api/notice' && M === 'GET') return send(res, 200, notice);
  if (p.startsWith('/api/live/') && M === 'GET') {
    const s = live[p.split('/')[3]];
    return send(res, 200, s ? { active: s.active, startedAt: s.startedAt, last: s.last } : { active: false });
  }
  if (p.startsWith('/api/stream/') && M === 'GET') {
    const id = p.split('/')[3];
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const s = live[id];
    res.write(`data: ${JSON.stringify(s ? { active: s.active, startedAt: s.startedAt, last: s.last } : { active: false })}\n\n`);
    (clients[id] = clients[id] || new Set()).add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); clients[id] && clients[id].delete(res); });
    return;
  }

  // ---------- driver ----------
  if (p === '/api/driver/login' && M === 'POST') {
    const b = await readBody(req);
    if (blocked(req)) return send(res, 429, { error: 'Too many wrong keys. Try again in 10 minutes.' });
    const key = String(b.key || '');
    const d = key && drivers.find((x) => same(x.key, key));
    if (d) return send(res, 200, { ok: true, name: d.name, routeId: d.routeId });
    if (key && SHARED_DRIVER_KEY && same(SHARED_DRIVER_KEY, key)) return send(res, 200, { ok: true, name: 'Driver', routeId: null });
    noteFail(req);
    return send(res, 401, { error: 'Wrong driver key' });
  }

  if (p === '/api/trip' && M === 'POST') {
    const b = await readBody(req);
    const d = driverAuth(req, res, b); if (!d) return;
    if (b.action === 'start') {
      if (current[b.routeId]) endTrip(b.routeId, 'restarted');
      live[b.routeId] = { active: true, startedAt: Date.now(), seen: Date.now(), last: null, driver: d.name };
      const t = { id: newId('t'), routeId: b.routeId, driver: d.name, startedAt: Date.now(), endedAt: null, points: 0 };
      current[b.routeId] = t; trips.push(t); trips = trips.slice(-300); save('trips.json', trips);
      broadcast(b.routeId);
    } else endTrip(b.routeId, 'driver');
    return send(res, 200, { ok: true });
  }

  if (p === '/api/location' && M === 'POST') {
    const b = await readBody(req);
    const d = driverAuth(req, res, b); if (!d) return;
    const pts = (Array.isArray(b.points) ? b.points : []).filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng) && Math.abs(x.lat) <= 90 && Math.abs(x.lng) <= 180);
    if (pts.length) {
      pts.sort((a, c) => a.ts - c.ts);
      const s = live[b.routeId] || (live[b.routeId] = { active: true, startedAt: Date.now(), driver: d.name });
      s.active = true; s.seen = Date.now(); s.driver = d.name;
      const l = pts[pts.length - 1];
      if (!s.last || l.ts >= s.last.ts) s.last = { lat: l.lat, lng: l.lng, speed: Number(l.speed) || 0, accuracy: Number(l.accuracy) || 0, ts: l.ts };
      if (!current[b.routeId]) { const t = { id: newId('t'), routeId: b.routeId, driver: d.name, startedAt: Date.now(), endedAt: null, points: 0 }; current[b.routeId] = t; trips.push(t); }
      current[b.routeId].points += pts.length;
      broadcast(b.routeId);
    }
    return send(res, 200, { ok: true, received: pts.length });
  }

  if (p === '/api/stop' && M === 'POST') {
    const b = await readBody(req);
    const d = driverAuth(req, res, b); if (!d) return;
    const route = routes.find((r) => r.id === b.routeId);
    const stop = route.stops[b.stopIndex];
    const lat = num(b.lat, 90), lng = num(b.lng, 180);
    if (!stop || lat === null || lng === null) return send(res, 400, { error: 'Bad stop' });
    stop.lat = lat; stop.lng = lng; save('routes.json', routes);
    return send(res, 200, { ok: true });
  }

  // ---------- admin ----------
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req, res)) return;
    const a = p.slice('/api/admin/'.length);

    if (a === 'login' && M === 'POST') return send(res, 200, { ok: true });

    if (a === 'live' && M === 'GET') {
      return send(res, 200, routes.map((r) => {
        const s = live[r.id] || {};
        return { routeId: r.id, routeName: r.name, bus: r.bus || '', active: !!s.active, driver: s.driver || null, startedAt: s.startedAt || null, seen: s.seen || null, last: s.last || null };
      }));
    }
    if (a === 'endtrip' && M === 'POST') { const b = await readBody(req); endTrip(b.routeId, 'admin'); return send(res, 200, { ok: true }); }

    if (a === 'routes' && M === 'PUT') {
      const b = await readBody(req);
      const clean = cleanRoutes(b);
      if (!clean) return send(res, 400, { error: 'Need at least one route' });
      const keep = new Set(clean.map((r) => r.id));
      Object.keys(live).forEach((id) => { if (!keep.has(id)) { endTrip(id, 'route removed'); delete live[id]; } });
      routes = clean; save('routes.json', routes);
      let changed = false;
      drivers.forEach((d) => { if (d.routeId && !keep.has(d.routeId)) { d.routeId = null; changed = true; } });
      if (changed) save('drivers.json', drivers);
      return send(res, 200, routes);
    }

    if (a === 'drivers' && M === 'GET') return send(res, 200, drivers);
    if (a === 'drivers' && M === 'PUT') {
      const b = await readBody(req);
      const r = cleanDrivers(b);
      if (r.error) return send(res, 400, { error: r.error });
      drivers = r.drivers; save('drivers.json', drivers);
      return send(res, 200, drivers);
    }

    if (a === 'notice' && M === 'PUT') {
      const b = await readBody(req);
      notice = { text: String(b.text || '').trim().slice(0, 500), updatedAt: Date.now() };
      save('notice.json', notice);
      return send(res, 200, notice);
    }

    if (a === 'trips' && M === 'GET') return send(res, 200, trips.slice(-100).reverse().map((t) => ({ ...t, routeName: (routes.find((r) => r.id === t.routeId) || {}).name || t.routeId })));

    return send(res, 404, { error: 'Not found' });
  }

  // ---------- static files ----------
  const file = p === '/' ? '/index.html' : p === '/student' ? '/student.html' : p === '/driver' ? '/driver.html' : p === '/admin' ? '/admin.html' : p;
  const full = path.normalize(path.join(PUBLIC, file));
  if (!full.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => {
  console.log(`JCER Bus Tracker on http://localhost:${PORT}`);
  if (ADMIN_KEY === 'admin123') console.log('WARNING: using the default admin key. Start with ADMIN_KEY=yourSecret node server.js');
});

// buses that stop sending for 5 minutes are marked offline and their trip is closed
setInterval(() => {
  const now = Date.now();
  for (const id of Object.keys(live)) {
    const s = live[id];
    if (s.active && now - (s.seen || s.startedAt) > 5 * 60000) endTrip(id, 'signal lost');
  }
}, 30000);
