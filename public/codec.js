// MotoCom — códec IMA ADPCM y detector de voz (VAD).
// Misma lógica que la app Android (ImaAdpcm.java / Vad.java): no cambiar una sin la otra.
// Audio: 16 kHz, mono, 16 bit. Paquete = 40 ms = 640 muestras -> 324 bytes.
(function (root) {
  'use strict';
  const STEP = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
  const IDX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

  const SAMPLE_RATE = 16000;
  const FRAME = 320;           // 20 ms (unidad de VAD y de reproducción)
  const PACKET = 640;          // 40 ms por paquete de red

  function clamp16(v) { return v > 32767 ? 32767 : (v < -32768 ? -32768 : v); }

  /** Codifica Int16Array (longitud par) -> Uint8Array con cabecera de 4 bytes. */
  function encode(pcm, state) {
    // state = {pred, idx} persiste entre paquetes para continuidad; la cabecera
    // permite decodificar cada paquete por separado.
    const n = pcm.length;
    const out = new Uint8Array(4 + (n >> 1));
    let pred = state.pred, idx = state.idx;
    out[0] = pred & 0xff; out[1] = (pred >> 8) & 0xff; out[2] = idx; out[3] = 0;
    for (let i = 0; i < n; i++) {
      const step = STEP[idx];
      let diff = pcm[i] - pred;
      let code = 0;
      if (diff < 0) { code = 8; diff = -diff; }
      let delta = step >> 3;
      if (diff >= step) { code |= 4; diff -= step; delta += step; }
      if (diff >= (step >> 1)) { code |= 2; diff -= step >> 1; delta += step >> 1; }
      if (diff >= (step >> 2)) { code |= 1; delta += step >> 2; }
      pred = clamp16((code & 8) ? pred - delta : pred + delta);
      idx += IDX[code]; if (idx < 0) idx = 0; else if (idx > 88) idx = 88;
      if (i & 1) out[4 + (i >> 1)] |= code << 4; else out[4 + (i >> 1)] = code;
    }
    state.pred = pred; state.idx = idx;
    return out;
  }

  /** Decodifica Uint8Array (con cabecera) -> Int16Array. */
  function decode(buf, offset) {
    offset = offset || 0;
    let pred = (buf[offset] | (buf[offset + 1] << 8)); if (pred & 0x8000) pred -= 0x10000;
    let idx = buf[offset + 2]; if (idx > 88) idx = 88;
    const nbytes = buf.length - offset - 4;
    const out = new Int16Array(nbytes * 2);
    for (let i = 0; i < out.length; i++) {
      const b = buf[offset + 4 + (i >> 1)];
      const code = (i & 1) ? (b >> 4) : (b & 15);
      const step = STEP[idx];
      let delta = step >> 3;
      if (code & 4) delta += step;
      if (code & 2) delta += step >> 1;
      if (code & 1) delta += step >> 2;
      pred = clamp16((code & 8) ? pred - delta : pred + delta);
      idx += IDX[code]; if (idx < 0) idx = 0; else if (idx > 88) idx = 88;
      out[i] = pred;
    }
    return out;
  }

  /**
   * Detector de voz por energía con suelo de ruido por mínimos.
   * Suelo = nivel mínimo de los últimos 2 s: el viento constante lo sube y la voz
   * debe destacar `sensitivityDb` por encima. Abre con 2 tramas (40 ms), mantiene 600 ms.
   */
  class Vad {
    constructor(sensitivityDb) {
      this.sens = sensitivityDb || 10;
      this.win = new Float32Array(100);   // 100 tramas de 20 ms = 2 s
      this.wi = 0; this.init = false;
      this.floor = -60;
      this.open = false;
      this.run = 0;
      this.hang = 0;
      this.level = -90;
    }
    setSensitivity(db) { this.sens = db; }
    /** frame: Int16Array(320). Devuelve true si hay voz. */
    process(frame) {
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      const rms = Math.sqrt(sum / frame.length) / 32768;
      let db = rms > 0 ? 20 * Math.log10(rms) : -100;
      if (db < -90) db = -90;
      this.level = db;
      if (!this.init) { this.win.fill(db); this.init = true; }
      this.win[this.wi] = db; this.wi = (this.wi + 1) % this.win.length;
      let mn = 0;
      for (let i = 0; i < this.win.length; i++) if (this.win[i] < mn) mn = this.win[i];
      this.floor = mn < -75 ? -75 : mn;
      const speech = db > this.floor + this.sens && db > -55;
      if (speech) {
        this.run++;
        if (this.run >= 2) { this.open = true; this.hang = 30; }
      } else {
        this.run = 0;
        if (this.open && --this.hang <= 0) this.open = false;
      }
      return this.open;
    }
  }

  const api = { encode, decode, Vad, SAMPLE_RATE, FRAME, PACKET };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MotoCodec = api;
})(typeof self !== 'undefined' ? self : this);
