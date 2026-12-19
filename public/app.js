// MotoCom — cliente web (pensado para iPhone; también vale en cualquier navegador)
(function () {
  'use strict';
  const C = window.MotoCodec;
  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  };

  const qs = new URLSearchParams(location.search);
  $('name').value = store.get('mc_name', '');
  $('room').value = (qs.get('sala') || store.get('mc_room', '')).toUpperCase();
  $('sens').value = store.get('mc_sens', '10');
  $('vol').value = store.get('mc_vol', '1.5');

  let ctx, micNode, playNode, stream, ws, vad, wakeLock;
  let running = false, muted = false, myId = 0, seq = 0, retry = 0, pingTimer = 0;
  const peers = new Map();            // id -> {name, muted, last, el}
  const encState = { pred: 0, idx: 0 };
  const preroll = [];                 // últimas tramas antes de abrir el VAD
  let pending = null;                 // primera mitad de un paquete de 40 ms
  let wasOpen = false;

  function wsUrl() {
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  }

  function setStatus(txt, cls) { const s = $('status'); s.textContent = txt; s.className = cls; }

  // Pitidos locales (entrar/salir compañero, conexión) — útiles con el casco
  function beep(freqs) {
    if (!ctx) return;
    let t = ctx.currentTime + 0.01;
    for (const f of freqs) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.15, t + 0.01);
      g.gain.linearRampToValueAtTime(0, t + 0.12);
      o.start(t); o.stop(t + 0.13); t += 0.15;
    }
  }

  async function start() {
    const name = $('name').value.trim() || 'Motero';
    const room = $('room').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (room.length < 3) { alert('Pon un código de sala de al menos 3 letras o números'); return; }
    store.set('mc_name', name); store.set('mc_room', room);
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (e) {
      alert('Sin permiso de micrófono. En iPhone: Ajustes > Safari > Micrófono > Permitir.'); return;
    }
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule('worklet.js');
    const src = ctx.createMediaStreamSource(stream);
    micNode = new AudioWorkletNode(ctx, 'mic-proc');
    const sink = ctx.createGain(); sink.gain.value = 0;   // Safari solo procesa nodos conectados a la salida
    micNode.connect(sink); sink.connect(ctx.destination);
    playNode = new AudioWorkletNode(ctx, 'player-proc', { numberOfInputs: 0, outputChannelCount: [1] });
    src.connect(micNode); playNode.connect(ctx.destination);
    playNode.port.postMessage({ gain: parseFloat($('vol').value) });
    vad = new C.Vad(parseFloat($('sens').value));
    micNode.port.onmessage = (e) => onMicFrame(e.data);
    await ctx.resume();

    running = true;
    $('roomLbl').textContent = room;
    $('joinBox').classList.add('hidden'); $('liveBox').classList.remove('hidden');
    keepAwake();
    connect(name, room);
  }

  function connect(name, room) {
    if (!running) return;
    setStatus('Conectando…', 'off');
    ws = new WebSocket(wsUrl());
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      retry = 0;
      ws.send(JSON.stringify({ t: 'join', room, name, client: 'web' }));
      if (muted) ws.send(JSON.stringify({ t: 'mute', muted: true }));
      clearInterval(pingTimer);
      pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send('{"t":"ping"}'); }, 45000);
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') { onAudio(new Uint8Array(e.data)); return; }
      const m = JSON.parse(e.data);
      if (m.t === 'welcome') {
        myId = m.id; peers.clear();
        for (const p of m.peers) addPeer(p.id, p.name, p.muted);
        renderPeers(); setStatus('Conectado', 'on'); beep([660, 880]);
      } else if (m.t === 'join') { addPeer(m.id, m.name, false); renderPeers(); beep([880]); }
      else if (m.t === 'leave') { peers.delete(m.id); playNode.port.postMessage({ drop: m.id }); renderPeers(); beep([440]); }
      else if (m.t === 'mute') { const p = peers.get(m.id); if (p) { p.muted = m.muted; renderPeers(); } }
      else if (m.t === 'error') { setStatus(m.msg, 'err'); }
    };
    ws.onclose = () => {
      clearInterval(pingTimer);
      if (!running) return;
      setStatus('Sin conexión, reintentando…', 'err');
      if (retry === 0) beep([440, 330]);
      const wait = Math.min(10000, 1000 * Math.pow(2, retry++));
      setTimeout(() => connect(name, room), wait);
    };
    ws.onerror = () => {};
  }

  function addPeer(id, name, m) { peers.set(id, { name, muted: m, last: 0 }); }

  function renderPeers() {
    const ul = $('peers'); ul.innerHTML = '';
    if (peers.size === 0) { ul.innerHTML = '<li class="small">Esperando compañeros…</li>'; return; }
    for (const [id, p] of peers) {
      const li = document.createElement('li');
      const d = document.createElement('span'); d.className = 'dot'; p.el = d;
      li.appendChild(d);
      li.appendChild(document.createTextNode(p.name + (p.muted ? ' (micro silenciado)' : '')));
      ul.appendChild(li);
    }
  }

  function onAudio(buf) {
    if (buf[0] !== 1 || buf.length < 8) return;
    const id = buf[1];
    const pcm = C.decode(buf, 4);
    for (let o = 0; o + 320 <= pcm.length; o += 320) {
      const f = pcm.slice(o, o + 320);
      playNode.port.postMessage({ id, pcm: f }, [f.buffer]);
    }
    const p = peers.get(id); if (p) p.last = performance.now();
  }

  function onMicFrame(frame) {
    const open = vad.process(frame) && !muted;
    const lvl = Math.max(0, Math.min(100, (vad.level + 60) * 1.8));
    const m = $('meter'); m.style.width = lvl + '%'; m.className = open ? 'tx' : '';
    if (!open) {
      preroll.push(frame); if (preroll.length > 4) preroll.shift();
      if (wasOpen) { wasOpen = false; $('txLbl').textContent = muted ? 'Micro silenciado' : 'Micrófono escuchando'; }
      if (pending) { sendPacket(pending, new Int16Array(320)); pending = null; }
      return;
    }
    if (!wasOpen) {
      wasOpen = true; $('txLbl').textContent = 'Transmitiendo';
      for (const f of preroll) queue(f);   // no cortar la primera sílaba
      preroll.length = 0;
    }
    queue(frame);
  }

  function queue(f) {
    if (!pending) { pending = f; return; }
    sendPacket(pending, f); pending = null;
  }

  function sendPacket(a, b) {
    if (!ws || ws.readyState !== 1 || ws.bufferedAmount > 16000) return;
    const pcm = new Int16Array(640); pcm.set(a, 0); pcm.set(b, 320);
    const enc = C.encode(pcm, encState);
    const out = new Uint8Array(3 + enc.length);
    out[0] = 1; out[1] = (seq >> 8) & 255; out[2] = seq & 255; seq = (seq + 1) & 0xffff;
    out.set(enc, 3);
    ws.send(out);
  }

  // indicadores de quién habla
  setInterval(() => {
    const now = performance.now();
    for (const p of peers.values()) if (p.el) p.el.className = 'dot' + (now - p.last < 350 ? ' talk' : '');
  }, 150);

  async function keepAwake() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && running) { keepAwake(); if (ctx) ctx.resume(); }
  });

  function stop() {
    running = false;
    try { ws && ws.close(); } catch {}
    try { stream && stream.getTracks().forEach((t) => t.stop()); } catch {}
    try { ctx && ctx.close(); } catch {}
    try { wakeLock && wakeLock.release(); } catch {}
    peers.clear();
    $('liveBox').classList.add('hidden'); $('joinBox').classList.remove('hidden');
  }

  $('joinBtn').onclick = start;
  $('leaveBtn').onclick = stop;
  $('muteBtn').onclick = () => {
    muted = !muted;
    $('muteBtn').textContent = muted ? 'Activar micro' : 'Silenciar micro';
    $('muteBtn').className = muted ? 'mute' : 'sec';
    $('txLbl').textContent = muted ? 'Micro silenciado' : 'Micrófono escuchando';
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'mute', muted }));
  };
  $('sens').oninput = () => { store.set('mc_sens', $('sens').value); vad && vad.setSensitivity(parseFloat($('sens').value)); };
  $('vol').oninput = () => { store.set('mc_vol', $('vol').value); playNode && playNode.port.postMessage({ gain: parseFloat($('vol').value) }); };
  $('shareBtn').onclick = async () => {
    const url = location.origin + '/?sala=' + encodeURIComponent($('roomLbl').textContent);
    const text = 'Únete al intercom MotoCom. Sala ' + $('roomLbl').textContent + '. Android: app MotoCom con este código. iPhone: abre ' + url;
    try { if (navigator.share) { await navigator.share({ title: 'MotoCom', text, url }); return; } } catch { return; }
    try { await navigator.clipboard.writeText(text); alert('Enlace copiado'); } catch { prompt('Copia el enlace:', url); }
  };
  renderPeers();
})();
