// MotoCom — AudioWorklets: captura (remuestreo a 16 kHz) y reproducción (jitter buffer + mezcla).

// ---- Captura: entrada a la frecuencia del contexto -> Int16 @16 kHz en tramas de 320 ----
class MicProc extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;   // p. ej. 3 a 48 kHz
    this.pos = 0;                      // posición fraccional en la entrada
    this.acc = 0; this.accN = 0;       // promedio (paso bajo simple) entre muestras de salida
    this.frame = new Int16Array(320); this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i]; this.accN++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        let v = (this.acc / this.accN) * 32767;
        this.acc = 0; this.accN = 0;
        this.frame[this.n++] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
        if (this.n === 320) {
          this.port.postMessage(this.frame, [this.frame.buffer]);
          this.frame = new Int16Array(320); this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('mic-proc', MicProc);

// ---- Reproducción: una cola por compañero, mezcla y sube a la frecuencia del contexto ----
class PlayerProc extends AudioWorkletProcessor {
  constructor() {
    super();
    this.peers = new Map();            // id -> {q: [Int16Array], off, primed, last}
    this.step = 16000 / sampleRate;    // avance en muestras de 16 kHz por muestra de salida
    this.t = 0;
    this.cur = new Float32Array(320); this.curOk = false; this.prev = 0;
    this.gain = 1.5;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d.gain !== undefined) { this.gain = d.gain; return; }
      if (d.drop !== undefined) { this.peers.delete(d.drop); return; }
      let p = this.peers.get(d.id);
      if (!p) { p = { q: [], off: 0, primed: false }; this.peers.set(d.id, p); }
      p.q.push(d.pcm);
      // si la red trae ráfagas (TCP), recortamos retraso: máx. ~300 ms en cola
      while (p.q.length > 15) { p.q.shift(); p.off = 0; }
      if (!p.primed && p.q.length >= 3) p.primed = true;
    };
  }
  // Mezcla la siguiente trama de 20 ms a 16 kHz
  nextFrame() {
    const out = this.cur; out.fill(0);
    let any = false;
    for (const p of this.peers.values()) {
      if (!p.primed) continue;
      if (p.q.length === 0) { p.primed = false; continue; }   // se vació: re-precargar
      const f = p.q.shift();
      for (let i = 0; i < 320; i++) out[i] += f[i] / 32768;
      any = true;
    }
    if (any) for (let i = 0; i < 320; i++) {
      let v = out[i] * this.gain;
      out[i] = v > 1 ? 1 : v < -1 ? -1 : v;
    }
    return any;
  }
  process(_in, outputs) {
    const o = outputs[0][0];
    for (let i = 0; i < o.length; i++) {
      if (!this.curOk || this.t >= 320) {
        if (this.curOk) { this.prev = this.cur[319]; this.t -= 320; } else this.t = 0;
        this.nextFrame(); this.curOk = true;
      }
      const k = Math.floor(this.t), fr = this.t - k;
      const a = k === 0 ? this.prev : this.cur[k - 1];
      const b = this.cur[k];
      o[i] = a + (b - a) * fr;
      this.t += this.step;
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(o);
    return true;
  }
}
registerProcessor('player-proc', PlayerProc);
