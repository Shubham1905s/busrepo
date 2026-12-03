'use strict';
// JCER Bus Tracker: zero-dependency server (Node 16+).
// Run:  node server.js        (optional: PORT=8080 DRIVER_KEY=mysecret node server.js)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const DRIVER_KEY = process.env.DRIVER_KEY || 'jcer123';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const COORDS_FILE = path.join(DATA_DIR, 'stop-coords.json');
const MAX_BODY = 10 * 1024;

// ---- Routes (from the college transport sheet) ---------------------------
const routeData = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'routes.json'), 'utf8'));
const routes = new Map(); // id -> { id, n, name, bus, remark, stops: [{ name, time, lat, lng }] }
for (const r of routeData.routes) {
  routes.set(r.id, {
    id: r.id, n: r.n, name: r.name, bus: r.bus, remark: r.remark || '',
    stops: r.stops.map(([name, time]) => ({ name, time, lat: null, lng: null })),
  });
}

// Stop coordinates are saved by drivers standing at each stop (see driver page).
try {
  const saved = JSON.parse(fs.readFileSync(COORDS_FILE, 'utf8'));
  for (const [rid, stops] of Object.entries(saved)) {
    const route = routes.get(rid);
    if (!route) continue;
    for (const [i, c] of Object.entries(stops)) {
      const stop = route.stops[Number(i)];
      if (stop && Number.isFinite(c.lat) && Number.isFinite(c.lng)) { stop.lat = c.lat; stop.lng = c.lng; }
    }
  }
} catch (e) { /* no saved coordinates yet */ }

function saveCoords() {
  const out = {};
  for (const r of routes.values()) {
    r.stops.forEach((s, i) => {
      if (s.lat != null) (out[r.id] = out[r.id] || {})[i] = { lat: s.lat, lng: s.lng };
    });
  }
  const tmp = COORDS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, COORDS_FILE);
}

// ---- Live state ----------------------------------------------------------
const buses = new Map();   // routeId -> { busId, lat, lng, speed, heading, time, active }
const clients = new Set(); // open SSE responses

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

function keyOk(provided) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(DRIVER_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

async function handleApi(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/routes') {
    return sendJson(res, 200, { college: routeData.college, note: routeData.note, routes: [...routes.values()] });
  }

  if (req.method === 'GET' && pathname === '/api/buses') {
    return sendJson(res, 200, [...buses.values()]);
  }

  if (req.method === 'GET' && pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify([...buses.values()])}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  const driverPaths = ['/api/location', '/api/stop', '/api/stop-location'];
  if (req.method === 'POST' && driverPaths.includes(pathname)) {
    let body;
    try { body = await readJson(req); }
    catch (e) { return sendJson(res, e.message === 'too_large' ? 413 : 400, { error: e.message }); }
    if (!keyOk(req.headers['x-driver-key'])) return sendJson(res, 401, { error: 'bad_key' });

    const rid = String(body.busId || body.routeId || '');
    const route = routes.get(rid);
    if (!route) return sendJson(res, 400, { error: 'bad_route' });

    // Save the GPS position of one pickup stop.
    if (pathname === '/api/stop-location') {
      const i = body.index;
      if (!Number.isInteger(i) || i < 0 || i >= route.stops.length) return sendJson(res, 400, { error: 'bad_stop' });
      if (!isNum(body.lat) || body.lat < -90 || body.lat > 90) return sendJson(res, 400, { error: 'bad_lat' });
      if (!isNum(body.lng) || body.lng < -180 || body.lng > 180) return sendJson(res, 400, { error: 'bad_lng' });
      route.stops[i].lat = body.lat;
      route.stops[i].lng = body.lng;
      try { saveCoords(); } catch (e) { return sendJson(res, 500, { error: 'could_not_save' }); }
      broadcast('route', route);
      return sendJson(res, 200, { ok: true });
    }

    const now = Date.now();
    const prev = buses.get(rid);

    if (pathname === '/api/stop') {
      if (prev) {
        const stopped = { ...prev, active: false, time: now };
        buses.set(rid, stopped);
        broadcast('bus', stopped);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (!isNum(body.lat) || body.lat < -90 || body.lat > 90) return sendJson(res, 400, { error: 'bad_lat' });
    if (!isNum(body.lng) || body.lng < -180 || body.lng > 180) return sendJson(res, 400, { error: 'bad_lng' });
    const speed = isNum(body.speed) && body.speed >= 0 ? Math.min(body.speed, 200) : 0; // km/h
    const heading = isNum(body.heading) ? body.heading : null;
    let time = isNum(body.time) ? body.time : now;
    if (time > now + 60000) time = now;

    // Ignore points older than the one we already hold (queued uploads arriving late).
    if (prev && prev.active && time <= prev.time) return sendJson(res, 200, { ok: true, ignored: true });

    const bus = { busId: rid, lat: body.lat, lng: body.lng, speed, heading, time, active: true };
    buses.set(rid, bus);
    broadcast('bus', bus);
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'not_found' });
}

function serveStatic(req, res, pathname) {
  const pages = { '/': 'index.html', '/driver': 'driver.html', '/student': 'student.html' };
  let rel;
  try { rel = pages[pathname] || decodeURIComponent(pathname).replace(/^\/+/, ''); }
  catch (e) { res.writeHead(400); return res.end('Bad request'); }
  const file = path.resolve(PUBLIC_DIR, rel);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch (e) { res.writeHead(400); return res.end('Bad request'); }
  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch(() => sendJson(res, 500, { error: 'server_error' }));
  } else if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, pathname);
  } else {
    res.writeHead(405);
    res.end('Method not allowed');
  }
});

// Keep SSE connections alive through proxies.
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25000).unref();

server.listen(PORT, () => {
  console.log(`JCER Bus Tracker running on http://localhost:${PORT}`);
  console.log(`  Driver page : http://localhost:${PORT}/driver`);
  console.log(`  Student page: http://localhost:${PORT}/student`);
  console.log(`  ${routes.size} routes loaded`);
  if (!process.env.DRIVER_KEY) console.log('  Driver key  : jcer123 (set DRIVER_KEY to change it)');
});
