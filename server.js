// MotoCom — servidor relay de voz para intercom de moto
// Un único proceso Node.js: sirve el cliente web (iPhone) y reenvía la voz
// entre los móviles de una misma sala. No decodifica audio: solo reenvía.
//
//   PORT=8080 ACCESS_KEY=opcional node server.js
//
// Protocolo (WebSocket, ruta /ws):
//   Texto (JSON):
//     cliente -> {t:"join", room, name, key?, client}
//     cliente -> {t:"ping"}                (cada ~45 s, mantiene vivo NAT/hosting)
//     cliente -> {t:"mute", muted:bool}
//     servidor-> {t:"welcome", id, room, peers:[{id,name,muted}]}
//     servidor-> {t:"join", id, name} | {t:"leave", id} | {t:"mute", id, muted}
//     servidor-> {t:"error", msg}  | {t:"pong"}
//   Binario (audio):
//     cliente -> [0x01][seq u16 BE][payload ADPCM]
//     servidor-> [0x01][id u8][seq u16 BE][payload ADPCM]

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '8080', 10);
const ACCESS_KEY = process.env.ACCESS_KEY || '';
const MAX_PER_ROOM = parseInt(process.env.MAX_PER_ROOM || '12', 10);
const MAX_AUDIO_BYTES = 1500;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};


// ─────────────────────────────────────────────────────────────────────────────
// ShowPilot · acceso con usuario y contraseña (rutas /acceso/*)
// Estado duradero en variables de entorno de Render (sobrevive a reinicios):
//   SP_AUTH   = usuario:sal:hash scrypt     SP_EPOCH = contador de "cerrar sesión en todos"
// Se escriben con la API de Render (RENDER_API_KEY + RENDER_SERVICE_ID, este último lo pone Render).
// SP_TOKEN_SECRET: secreto para firmar sesiones (Render lo genera).
// ─────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto');
const https = require('https');
const SP_ORIGINS = ['https://cue.escena.local'];
let spAuth = process.env.SP_AUTH || '';
let spEpoch = parseInt(process.env.SP_EPOCH || '0', 10) || 0;
const spSecret = process.env.SP_TOKEN_SECRET || '';
const spTries = new Map();

function spRenderSet(key, value) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.RENDER_API_KEY, svc = process.env.RENDER_SERVICE_ID;
    if (!apiKey || !svc) return reject(new Error('Falta RENDER_API_KEY en Render: no se puede guardar de forma permanente'));
    const body = JSON.stringify({ value: String(value) });
    const req = https.request({ hostname: 'api.render.com', path: `/v1/services/${svc}/env-vars/${key}`, method: 'PUT',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let d = ''; res.on('data', (c) => d += c); res.on('end', () => res.statusCode < 300 ? resolve() : reject(new Error('Render API ' + res.statusCode + ': ' + d.slice(0, 120))));
    });
    req.on('error', reject); req.setTimeout(10000, () => req.destroy(new Error('Render API sin respuesta')));
    req.end(body);
  });
}
// Los cambios de variables solo valen tras un despliegue: el servidor gratuito se duerme y al despertar
// vuelve a las variables del último despliegue. Por eso, tras guardar, se lanza un despliegue con el Deploy Hook.
function spRedeploy() {
  const hook = process.env.RENDER_DEPLOY_HOOK || '';
  if (!/^https:\/\/api\.render\.com\/deploy\//.test(hook)) { log('ShowPilot · AVISO: falta RENDER_DEPLOY_HOOK; el cambio se perderá al reiniciar'); return; }
  const u = new URL(hook);
  const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'POST' }, (res) => { res.resume(); log('ShowPilot · despliegue para guardar cambios: ' + res.statusCode); });
  req.on('error', (e) => log('ShowPilot · despliegue fallido: ' + e.message)); req.setTimeout(10000, () => req.destroy()); req.end();
}
function spHash(pass, salt) { return crypto.scryptSync(String(pass), salt, 32).toString('hex'); }
function spParse() { const [u, salt, hash] = spAuth.split(':'); return u && salt && hash ? { u, salt, hash } : null; }
function spKey() { const a = spParse(); return crypto.createHmac('sha256', spSecret).update((a ? a.hash : '') + ':' + spEpoch).digest(); }
function spSign(obj) { const b = Buffer.from(JSON.stringify(obj)).toString('base64url'); return b + '.' + crypto.createHmac('sha256', spKey()).update(b).digest('base64url'); }
function spVerify(tok) {
  const [b, sig] = String(tok || '').split('.'); if (!b || !sig) return null;
  const want = crypto.createHmac('sha256', spKey()).update(b).digest('base64url');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try { const o = JSON.parse(Buffer.from(b, 'base64url').toString()); return o.e === spEpoch ? o : null; } catch { return null; }
}
function spCheckPass(user, pass) {
  const a = spParse(); if (!a) return false;
  const h = spHash(pass, a.salt);
  return String(user).trim().toLowerCase() === a.u && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(a.hash));
}
function spLimited(ip) {
  const now = Date.now(), r = spTries.get(ip) || { n: 0, t: now };
  if (now - r.t > 10 * 60000) { r.n = 0; r.t = now; }
  r.n++; spTries.set(ip, r); return r.n > 10;
}
async function spHandle(req, res, url) {
  const origin = req.headers.origin || '';
  const cors = { 'Access-Control-Allow-Origin': SP_ORIGINS.includes(origin) ? origin : SP_ORIGINS[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin', 'Cache-Control': 'no-store' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
  const reply = (code, obj) => { res.writeHead(code, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method !== 'POST') return reply(405, { ok: false });
  let raw = ''; for await (const c of req) { raw += c; if (raw.length > 4096) return reply(413, { ok: false }); }
  let m = {}; try { m = JSON.parse(raw || '{}'); } catch { return reply(400, { ok: false, error: 'Petición no válida' }); }
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const route = url.pathname.replace('/acceso/', '');
  try {
    if (route === 'estado') return reply(200, { ok: true, configured: !!spParse(), persistent: !!process.env.RENDER_API_KEY && !!process.env.RENDER_DEPLOY_HOOK });
    if (!spSecret) return reply(503, { ok: false, error: 'Falta SP_TOKEN_SECRET en el servidor' });
    if (route === 'crear') {
      if (spParse()) return reply(409, { ok: false, error: 'El usuario ya existe' });
      const user = String(m.user || '').trim().toLowerCase(), pass = String(m.pass || '');
      if (!/^[a-z0-9._@-]{3,40}$/.test(user)) return reply(400, { ok: false, error: 'Usuario: 3–40 letras, números o . _ - @' });
      if (pass.length < 8) return reply(400, { ok: false, error: 'La contraseña debe tener al menos 8 caracteres' });
      const salt = crypto.randomBytes(16).toString('hex'), val = user + ':' + salt + ':' + spHash(pass, salt);
      await spRenderSet('SP_AUTH', val); spAuth = val; spRedeploy();
      log('ShowPilot · usuario creado');
      return reply(200, { ok: true, token: spSign({ u: user, e: spEpoch, iat: Date.now(), dev: String(m.device || '').slice(0, 60) }) });
    }
    if (route === 'entrar') {
      if (spLimited(ip)) return reply(429, { ok: false, error: 'Demasiados intentos. Espera unos minutos.' });
      if (!spParse()) return reply(409, { ok: false, error: 'Todavía no hay usuario creado', setup: true });
      if (!spCheckPass(m.user, m.pass)) return reply(401, { ok: false, error: 'Usuario o contraseña incorrectos' });
      log('ShowPilot · inicio de sesión en ' + String(m.device || '?').slice(0, 60));
      return reply(200, { ok: true, token: spSign({ u: spParse().u, e: spEpoch, iat: Date.now(), dev: String(m.device || '').slice(0, 60) }) });
    }
    if (route === 'comprobar') {
      if (!spParse()) return reply(200, { ok: true, unverified: true });   // servidor sin datos: no se echa a nadie
      const t = spVerify(m.token);
      return t ? reply(200, { ok: true, user: t.u }) : reply(401, { ok: false, revoked: true, error: 'La sesión se ha cerrado. Vuelve a entrar.' });
    }
    if (route === 'cerrar-todo' || route === 'cambiar') {
      if (spLimited(ip)) return reply(429, { ok: false, error: 'Demasiados intentos. Espera unos minutos.' });
      if (!spVerify(m.token) || !spCheckPass(m.user, m.pass)) return reply(401, { ok: false, error: 'Contraseña incorrecta' });
      if (route === 'cambiar') {
        const pass = String(m.newPass || ''); if (pass.length < 8) return reply(400, { ok: false, error: 'La nueva contraseña debe tener al menos 8 caracteres' });
        const a = spParse(), salt = crypto.randomBytes(16).toString('hex'), val = a.u + ':' + salt + ':' + spHash(pass, salt);
        await spRenderSet('SP_AUTH', val); spAuth = val;
      }
      const next = spEpoch + 1; await spRenderSet('SP_EPOCH', next); spEpoch = next; spRedeploy();
      log('ShowPilot · sesiones cerradas en todos los PC (' + route + ')');
      return reply(200, { ok: true, token: spSign({ u: spParse().u, e: spEpoch, iat: Date.now(), dev: String(m.device || '').slice(0, 60) }) });
    }
    return reply(404, { ok: false });
  } catch (e) { log('ShowPilot · error: ' + e.message); return reply(500, { ok: false, error: e.message }); }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/acceso/')) { spHandle(req, res, url); return; }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: wss.clients.size }));
    return;
  }
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('No encontrado'); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096, perMessageDeflate: false });

/** room code -> Map<id, ws> */
const rooms = new Map();

function cleanRoom(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12); }
function cleanName(s) { return String(s || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 20) || 'Motero'; }

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(room, obj, except) {
  const m = rooms.get(room); if (!m) return;
  const msg = JSON.stringify(obj);
  for (const [id, c] of m) if (id !== except && c.readyState === 1) c.send(msg);
}

function freeId(m) {
  for (let i = 1; i < 255; i++) if (!m.has(i)) return i;
  return 0;
}

function leave(ws) {
  if (!ws.room) return;
  const m = rooms.get(ws.room);
  if (m) {
    m.delete(ws.id);
    if (m.size === 0) rooms.delete(ws.room);
    else broadcast(ws.room, { t: 'leave', id: ws.id });
  }
  log(`${ws.name} sale de ${ws.room}`);
  ws.room = null;
}

function log(s) { console.log(new Date().toISOString(), s); }

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.room = null;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data, isBinary) => {
    ws.isAlive = true;
    if (isBinary) {
      if (!ws.room || ws.muted) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data);
      if (buf.length < 4 || buf.length > MAX_AUDIO_BYTES || buf[0] !== 0x01) return;
      const out = Buffer.allocUnsafe(buf.length + 1);
      out[0] = 0x01; out[1] = ws.id; buf.copy(out, 2, 1);
      const m = rooms.get(ws.room); if (!m) return;
      for (const [id, c] of m) {
        // Si el receptor va saturado (mala cobertura), se descarta audio viejo
        if (id !== ws.id && c.readyState === 1 && c.bufferedAmount < 32 * 1024) c.send(out, { binary: true });
      }
      return;
    }
    let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
    switch (msg.t) {
      case 'join': {
        if (ACCESS_KEY && msg.key !== ACCESS_KEY) { send(ws, { t: 'error', msg: 'Clave del servidor incorrecta' }); ws.close(4001); return; }
        const room = cleanRoom(msg.room);
        if (room.length < 3) { send(ws, { t: 'error', msg: 'Código de sala no válido' }); return; }
        leave(ws);
        let m = rooms.get(room); if (!m) { m = new Map(); rooms.set(room, m); }
        if (m.size >= MAX_PER_ROOM) { send(ws, { t: 'error', msg: 'Sala llena' }); return; }
        ws.id = freeId(m); ws.room = room; ws.name = cleanName(msg.name); ws.muted = false;
        m.set(ws.id, ws);
        const peers = [...m.values()].filter(c => c !== ws).map(c => ({ id: c.id, name: c.name, muted: c.muted }));
        send(ws, { t: 'welcome', id: ws.id, room, peers });
        broadcast(room, { t: 'join', id: ws.id, name: ws.name }, ws.id);
        log(`${ws.name} (${msg.client || '?'}) entra en ${room} [${m.size}]`);
        break;
      }
      case 'ping': send(ws, { t: 'pong' }); break;
      case 'mute':
        if (!ws.room) return;
        ws.muted = !!msg.muted;
        broadcast(ws.room, { t: 'mute', id: ws.id, muted: ws.muted }, ws.id);
        break;
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => {});
});

// Detecta móviles que se quedaron sin cobertura sin cerrar la conexión
const hb = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 60000);
wss.on('close', () => clearInterval(hb));

server.listen(PORT, () => log(`MotoCom escuchando en :${PORT}${ACCESS_KEY ? ' (con clave)' : ''}`));

module.exports = { server, wss };
