'use strict';
/**
 * Baham Tell Free — relay / signaling server.
 *
 * Roles:
 *   - "android": the companion app on the phone that holds the SIM.
 *   - "web":     the PWA opened on the iPhone.
 *
 * Both connect to  wss://HOST/ws?role=android|web&room=PAIRING_CODE
 * The pairing code is the shared secret: pick a long random one.
 * Messages are JSON and are relayed verbatim to the other role in the room.
 * When the Android side reports an incoming call, web-push notifications
 * are sent to every PWA subscription registered for that room.
 *
 * Env:
 *   PORT              listen port (default 8080)
 *   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT
 *                     set these in production so push subscriptions survive
 *                     restarts. If unset, ephemeral keys are generated and
 *                     subscriptions stop working after a restart.
 *   SUBS_FILE         where push subscriptions are stored (default ./subs.json)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const webpush = require('web-push');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = fs.existsSync(path.join(__dirname,'public')) ? path.join(__dirname,'public') : __dirname;
const SUBS_FILE = process.env.SUBS_FILE || path.join(__dirname, 'subs.json');

// ---------- VAPID ----------
let vapidPublic = process.env.VAPID_PUBLIC_KEY;
let vapidPrivate = process.env.VAPID_PRIVATE_KEY;
if (!vapidPublic || !vapidPrivate) {
  const keys = webpush.generateVAPIDKeys();
  vapidPublic = keys.publicKey;
  vapidPrivate = keys.privateKey;
  console.warn('[push] VAPID keys not set in env — generated ephemeral keys.');
  console.warn('[push] Set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY so subscriptions survive restarts:');
  console.warn('  VAPID_PUBLIC_KEY=' + vapidPublic);
  console.warn('  VAPID_PRIVATE_KEY=' + vapidPrivate);
}
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:you@example.com', vapidPublic, vapidPrivate);

// ---------- push subscriptions: { room: [subscription, ...] } ----------
let subs = {};
try { subs = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')); } catch (_) { subs = {}; }
function saveSubs() {
  try { fs.writeFileSync(SUBS_FILE, JSON.stringify(subs)); } catch (e) { console.error('[push] save failed', e.message); }
}

async function pushToRoom(room, payload) {
  const list = subs[room] || [];
  if (!list.length) return;
  const dead = [];
  await Promise.all(list.map(async (sub) => {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 60, urgency: 'high' });
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) dead.push(sub.endpoint);
      else console.error('[push] send failed', e.statusCode || e.message);
    }
  }));
  if (dead.length) {
    subs[room] = list.filter((s) => !dead.includes(s.endpoint));
    saveSubs();
  }
}

// ---------- rooms ----------
const rooms = new Map(); // room -> { android:Set<ws>, web:Set<ws>, lastCall:object|null }
function roomOf(code) {
  if (!rooms.has(code)) rooms.set(code, { android: new Set(), web: new Set(), lastCall: null });
  return rooms.get(code);
}
function presence(room) {
  const r = roomOf(room);
  return { type: 'presence', androidOnline: r.android.size > 0, webOnline: r.web.size > 0 };
}
function broadcastPresence(room) {
  const msg = JSON.stringify(presence(room));
  const r = roomOf(room);
  for (const ws of [...r.android, ...r.web]) if (ws.readyState === ws.OPEN) ws.send(msg);
}

// ---------- HTTP static + API ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon'
};

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(data));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }

  if (url.pathname === '/api/vapid-public-key') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ key: vapidPublic }));
  }

  if (url.pathname === '/api/subscribe' && req.method === 'POST') {
    try {
      const { room, subscription } = JSON.parse(await readBody(req));
      if (!room || !subscription || !subscription.endpoint) throw new Error('bad body');
      subs[room] = subs[room] || [];
      if (!subs[room].some((s) => s.endpoint === subscription.endpoint)) {
        subs[room].push(subscription);
        saveSubs();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"ok":true}');
    } catch (e) {
      res.writeHead(400); return res.end('bad request');
    }
  }

  // static files (PWA)
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.join(PUBLIC_DIR, path.normalize(file));
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      // app.js/index.html must never be stale after an update upload.
      'Cache-Control': (file === '/sw.js' || file === '/app.js' || file === '/index.html')
        ? 'no-cache' : 'public, max-age=300'
    });
    res.end(data);
  });
});

// ---------- WebSocket relay ----------
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const role = url.searchParams.get('role');
  const room = url.searchParams.get('room') || '';
  if ((role !== 'android' && role !== 'web') || room.length < 6) {
    ws.close(4001, 'role and room (>=6 chars) required');
    return;
  }
  const r = roomOf(room);
  r[role].add(ws);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  console.log(`[ws] ${role} joined room ${room.slice(0, 3)}… (${r.android.size} android, ${r.web.size} web)`);
  broadcastPresence(room);
  // Replay the current call state to a (re)connecting iPhone so a socket
  // drop mid-call doesn't leave it stuck on "dialing" forever.
  if (role === 'web' && r.lastCall) ws.send(JSON.stringify(r.lastCall));

  ws.on('message', (raw, isBinary) => {
    if (isBinary) { // direct-audio PCM frames: relay untouched
      const other = role === 'android' ? 'web' : 'android';
      for (const peer of r[other]) if (peer.readyState === peer.OPEN) peer.send(raw);
      return;
    }
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (msg.type === 'ping') { // app-level heartbeat, reply to sender only
      if (ws.readyState === ws.OPEN) ws.send('{"type":"pong"}');
      return;
    }
    if (role === 'android' && (msg.type === 'call_state' || msg.type === 'incoming_call')) {
      r.lastCall = (msg.state === 'ended' || msg.state === 'idle') ? null : msg;
    }
    const other = role === 'android' ? 'web' : 'android';
    const text = JSON.stringify(msg);
    for (const peer of r[other]) if (peer.readyState === peer.OPEN) peer.send(text);

    // Ring the iPhone even when the PWA is closed.
    if (role === 'android' && msg.type === 'incoming_call') {
      pushToRoom(room, {
        title: 'مكالمة واردة',
        body: msg.number ? `من ${msg.number}` : 'مكالمة على خط الأندرويد',
        room, kind: 'call', number: msg.number || ''
      }).catch(() => {});
    }
    if (role === 'android' && msg.type === 'sms_received') {
      pushToRoom(room, {
        title: 'رسالة جديدة',
        body: `${msg.from || ''}: ${(msg.body || '').slice(0, 80)}`,
        room, kind: 'sms'
      }).catch(() => {});
    }
  });

  ws.on('close', () => {
    r[role].delete(ws);
    if (r.android.size === 0 && r.web.size === 0) rooms.delete(room);
    else broadcastPresence(room);
  });
});

// keepalive: drop dead sockets (phones changing networks etc.)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`Baham Tell Free server on :${PORT}`));
