// worklet.js: runs on the audio thread (AudioWorklet). Two processors:
//   "ic-capture"  microphone -> 16 kHz mono PCM16 frames of exactly 20 ms (320 samples = 640 bytes), posted to the page.
//   "ic-player"   16 kHz PCM16 chunks from the server -> speakers, with a small jitter buffer, instant flush (barge-in) and a play-position report.
// Nothing here allocates per sample, so a 20 ms frame costs microseconds, far inside the 20 ms media-path budget.
const RATE = 16000, FRAME = 320;

class Capture extends AudioWorkletProcessor {
  constructor() {
    super(); this.ratio = sampleRate / RATE; this.acc = 0; this.sum = 0; this.cnt = 0; this.out = new Int16Array(FRAME); this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]; if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.sum += ch[i]; this.cnt++; this.acc += 1;
      if (this.acc >= this.ratio) { // box-filter decimation: average the input samples that fall into one 16 kHz sample
        this.acc -= this.ratio; let v = this.sum / this.cnt; this.sum = 0; this.cnt = 0;
        v = v > 1 ? 1 : v < -1 ? -1 : v; this.out[this.n++] = v < 0 ? v * 32768 : v * 32767;
        if (this.n === FRAME) { const buf = this.out.buffer; this.port.postMessage(buf, [buf]); this.out = new Int16Array(FRAME); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor("ic-capture", Capture);

class Player extends AudioWorkletProcessor {
  constructor() {
    super(); this.cap = RATE * 60; this.buf = new Float32Array(this.cap); this.r = 0; this.w = 0; this.len = 0; this.pos = 0; this.step = RATE / sampleRate; this.frac = 0;
    this.started = false; this.minStart = RATE * 0.12; this.played = 0; this.tick = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m && m.type === "flush") { this.r = 0; this.w = 0; this.len = 0; this.started = false; this.frac = 0; this.played = 0; this.port.postMessage({ type: "flushed" }); return; }
      if (m && m.pcm) { const a = new Int16Array(m.pcm); for (let i = 0; i < a.length && this.len < this.cap; i++) { this.buf[this.w] = a[i] / 32768; this.w = (this.w + 1) % this.cap; this.len++; } }
    };
  }
  process(_i, outputs) {
    const o = outputs[0][0]; if (!o) return true;
    if (!this.started && this.len >= this.minStart) this.started = true; // wait for ~120 ms so a network hiccup does not stutter the voice
    if (this.started && this.len === 0) this.started = false;
    for (let i = 0; i < o.length; i++) {
      if (!this.started || this.len < 2) { o[i] = 0; continue; }
      const a = this.buf[this.r], b = this.buf[(this.r + 1) % this.cap]; o[i] = a + (b - a) * this.frac; // linear interpolation when the output rate is not 16 kHz
      this.frac += this.step; while (this.frac >= 1 && this.len > 0) { this.frac -= 1; this.r = (this.r + 1) % this.cap; this.len--; this.played++; }
    }
    if (++this.tick % 16 === 0) this.port.postMessage({ type: "pos", played: this.played, buffered: this.len });
    return true;
  }
}
registerProcessor("ic-player", Player);
