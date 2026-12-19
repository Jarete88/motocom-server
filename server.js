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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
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
