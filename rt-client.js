// rt-client.js (browser): the live side of an interview round. It talks to the server's /rt WebSocket (server/rt.js).
//
//   Two modes, chosen from /api/health:
//   "stream"  the microphone is sent to the server as 16 kHz PCM16, 20 ms frames; the server does speech-to-text, turn detection and
//             (if a TTS provider is set) the voice, and streams PCM back. Used when STT_PROVIDER is configured.
//   "browser" Chrome's Web Speech does speech-to-text and voice; THIS file runs the same adaptive turn detector the server uses
//             (core/turn.js) and sends only finished turns. Used when no streaming provider is configured.
//
//   Both modes: one persistent recogniser/stream for the whole round (no stop/start between answers, so no lost words),
//   an end-of-turn that waits for unfinished sentences and thinking pauses, barge-in (talking over the interviewer stops it at once
//   and tells the server how much was actually heard), and typed answers as a fallback.
import { TurnDetector } from "./core/turn.js";
import { EnergyVad, AudioWindow, FRAME_MS } from "./core/vad.js";

export async function probe() {
  try { const r = await fetch("/api/health", { cache: "no-store" }); return r.ok ? await r.json() : null; } catch { return null; }
}
export const liveSupported = () => !!(window.WebSocket && (window.AudioContext || window.webkitAudioContext) && window.AudioWorkletNode);

// Chrome's Web Speech, kept running for the whole round and restarted the moment the browser stops it.
class SpeechIn {
  constructor(lang, h) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition; this.ok = !!SR; this.on = false; if (!SR) return;
    const r = (this.r = new SR()); r.lang = lang; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
    r.onresult = (e) => {
      let interim = "";
      for (let k = e.resultIndex; k < e.results.length; k++) { const res = e.results[k], t = (res[0] && res[0].transcript || "").trim(); if (!t) continue; if (res.isFinal) h.onFinal(t); else interim += (interim ? " " : "") + t; }
      if (interim) h.onPartial(interim);
    };
    const again = (n = 0) => { if (!this.on) return; try { r.start(); } catch { if (n < 8) setTimeout(() => again(n + 1), 120); } };
    r.onend = () => again();
    r.onerror = (e) => { if (e.error === "language-not-supported") r.lang = "en-US"; else if (e.error === "not-allowed" || e.error === "service-not-allowed") { this.on = false; h.onError && h.onError(e.error); } };
    this.again = again;
  }
  start() { if (!this.ok || this.on) return; this.on = true; this.again(); }
  stop() { if (!this.ok) return; this.on = false; try { this.r.stop(); } catch {} }
}

export class LiveSession {
  // o: { env, ui, cfg, round, policy, lang, health, persona(ev) -> {n,e,idx,pitch,rate}, onSay(ev), onNotice(msg) }
  constructor(o) {
    this.o = o; this.env = o.env; this.ui = o.ui; this.mode = "pending"; this.clock = 0; this.q = []; this.cur = null; this.sayById = new Map();
    this.lastAgentId = null; this.live = ""; this.stats = { turns: 0, bargeIns: 0, ackMs: [], typed: 0, ttfts: [] }; this.agentDoneAt = 0; this.firstSpeechAt = 0; this.frozen = false; this.closed = false; this.lvlN = 0; this.turnSentAt = 0;
    this.done = new Promise((res) => (this._res = res));
  }
  send(o) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }
  // ---------- connect ----------
  async connect() {
    this.typedOnly = !this.env.stream; // no microphone: the interviewer still works, the candidate types
    if (!this.typedOnly) await this.initAudio();
    const url = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/rt";
    const ws = (this.ws = new WebSocket(url)); ws.binaryType = "arraybuffer";
    await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("connect timeout")), 7000); ws.onopen = () => { clearTimeout(t); res(); }; ws.onerror = () => { clearTimeout(t); rej(new Error("connection failed")); }; });
    const ready = new Promise((res, rej) => { this._ready = res; setTimeout(() => rej(new Error("no session.ready")), 8000); });
    ws.onmessage = (m) => (typeof m.data === "string" ? this.onJson(m.data) : this.onPcm(m.data));
    ws.onclose = () => { if (!this.closed) this.finish(null, "closed"); };
    const h = this.o.health || {}, acc = this.o;
    const wantStream = !this.typedOnly && !!(h.stt && h.stt !== "browser");
    this.send({ type: "session.start", mode: wantStream ? "stream" : "browser", cfg: acc.cfg, round: acc.round, policy: acc.policy || {}, lang: acc.lang });
    await ready;
    if (this.mode === "browser" && !this.speech && !this.typedOnly) { this.speech = new SpeechIn(this.o.lang, { onPartial: (t) => this.onText(t, false), onFinal: (t) => this.onText(t, true), onError: () => this.notice("Microphone speech recognition was blocked. Type your answers below.") }); if (this.speech.ok) this.speech.start(); else this.notice("Speech recognition isn't supported in this browser. Use Chrome or Edge, or type your answers."); }
    this.ui.onTyped = (t) => this.typed(t);
    return this;
  }
  notice(msg) { this.o.onNotice && this.o.onNotice(msg); }
  // ---------- audio capture: 16 kHz mono, 20 ms frames ----------
  async initAudio() {
    let ctx; try { ctx = new AudioContext({ sampleRate: 16000, latencyHint: "interactive" }); } catch { ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" }); }
    this.ctx = ctx; await ctx.audioWorklet.addModule("worklet.js"); if (ctx.state === "suspended") await ctx.resume();
    this.src = ctx.createMediaStreamSource(this.env.stream);
    this.cap = new AudioWorkletNode(ctx, "ic-capture", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    const mute = ctx.createGain(); mute.gain.value = 0; this.src.connect(this.cap); this.cap.connect(mute); mute.connect(ctx.destination); // muted sink keeps the node pulled on every browser
    this.vad = new EnergyVad(); this.win = new AudioWindow();
    this.cap.port.onmessage = (e) => this.onFrame(e.data);
    this.play = new AudioWorkletNode(ctx, "ic-player", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] }); this.play.connect(ctx.destination);
    this.play.port.onmessage = (e) => { if (e.data && e.data.type === "pos") this.played = e.data; };
  }
  onFrame(buf) {
    if (this.closed) return;
    const i16 = new Int16Array(buf), { voiced, rms } = this.vad.push(i16); this.clock += FRAME_MS; this.win.push(this.clock, rms, voiced, this.vad.floor);
    if (voiced && this.agentDoneAt && !this.firstSpeechAt) { this.firstSpeechAt = performance.now(); if (this.mode === "stream") this.reportTtft(); }
    if (++this.lvlN % 3 === 0 && this.ui.level) this.ui.level(rms);
    if (this.mode === "stream") { if (this.ws.bufferedAmount < 1 << 20) this.ws.send(buf); }
    else if (this.mode === "browser" && this.det) this.det.frame(this.clock, voiced);
  }
  // ---------- browser mode: recogniser text -> turn detector ----------
  onText(t, final) { if (!this.det) return; this.det.transcript(this.clock, t, final); this.ui.you(this.det.text); }
  makeDetector(tp) {
    this.det = new TurnDetector({ baseSilenceMs: tp.baseSilenceMs, softCapMs: tp.softCapMs, hardCapMs: tp.hardCapMs, thinkMaxMs: tp.thinkMaxMs, finalGraceMs: tp.finalGraceMs, bargeInMs: 450 }, {
      onSpeechStart: () => { this.send({ type: "turn.speech_started" }); },
      onSpeculate: (text) => this.send({ type: "turn.speculate", text }),
      onSpeculateCancel: () => this.send({ type: "turn.speculate_cancel" }),
      onBargeIn: () => this.onBarge(),
      onEndOfTurn: (ev) => { if (this.frozen) return; const ttft = this.takeTtft(); const aud = this.win.window(ev.startT, ev.endT); this.stats.turns++; this.turnSentAt = performance.now(); this.send({ type: "turn.end", text: ev.text, durMs: Math.round(ev.durMs), reason: ev.reason, bargeIn: !!ev.bargeIn, aud, ...(ttft != null ? { ttftMs: ttft } : {}) }); },
    });
  }
  typed(text) {
    text = String(text || "").trim(); if (!text || this.frozen) return; this.stats.typed++; this.agentDoneAt = 0; this.firstSpeechAt = 0; // typing has no reliable "first word" time, so typed turns carry no ttftMs
    this.cancelSpeech(); this.det && this.det.reset(); this.ui.you(text); this.send({ type: "turn.speech_started" }); this.turnSentAt = performance.now();
    this.send({ type: "turn.end", text, durMs: 0, reason: "submitted", typed: true });
  }
  // ---------- messages from the server ----------
  onJson(txt) {
    let m; try { m = JSON.parse(txt); } catch { return; }
    switch (m.type) {
      case "session.ready": this.mode = m.mode; this.serverTts = !!(m.audio && m.audio.tts); this.policy = m.policy; if (this.mode === "browser") this.makeDetector(m.policy.timing); this._ready && this._ready(m); break;
      case "agent.say": this.onSay(m); break;
      case "agent.audio_start": { const ev = this.sayById.get(m.id); if (ev) this.showSpeaking(ev); this.markAudible(); break; }
      case "agent.audio_end": { if (!this.q.length) { this.ui.speaking(false); this.markAgentDone(); } this.env.meter.mute = false; break; }
      case "barge_in": this.play && this.play.port.postMessage({ type: "flush" }); this.ui.speaking(false); this.stats.bargeIns++; break;
      case "transcript.partial": this.ui.you((this.live + " " + m.text).trim()); break;
      case "transcript.final": this.live = (this.live + " " + m.text).trim(); this.ui.you(this.live); break;
      case "turn.listening": break;
      case "session.done": this.finish(m.result, "done"); break;
      case "coach.freeze": this.frozen = true; this.cancelSpeech(); this.o.onEvent && this.o.onEvent(m); break;
      case "error": if (m.fatal !== false) this.notice(m.message || "Something went wrong."); break;
      default: this.o.onEvent && this.o.onEvent(m); // unknown server events go to the optional onEvent(msg) callback
    }
  }
  onPcm(buf) { if (this.play && !this.closed) this.play.port.postMessage({ pcm: buf }, [buf]); }
  onSay(ev) {
    this.sayById.set(ev.id, ev); this.lastAgentId = ev.id; this.live = ""; this.o.onSay && this.o.onSay(ev);
    if (this.mode === "stream" && this.serverTts) { this.ui.cap(ev.text); return; } // the server voices it; audio_start shows who is speaking
    if (this.det && this.det.st === "speaking" && (ev.kind === "ack" || ev.kind === "nudge")) return; // never talk over the candidate with filler
    this.q.push({ ev, cancelled: false, cursor: 0 }); this.pump();
  }
  showSpeaking(ev) { this.agentDoneAt = 0; this.firstSpeechAt = 0; const p = (this.o.persona && this.o.persona(ev)) || {}; this.ui.who(p.n || "Interviewer", p.e); this.ui.cap(ev.text); this.ui.you(""); this.ui.speaking(true); this.env.meter.mute = true; }
  markAudible() { if (this.turnSentAt) { const ms = Math.round(performance.now() - this.turnSentAt); this.turnSentAt = 0; this.stats.ackMs.push(ms); this.send({ type: "client.metric", name: "ack_start_ms", value: ms }); } }
  // ---------- browser voice: queue, speak, report how much was heard ----------
  pump() {
    if (this.cur || !this.q.length || this.closed) return;
    const it = (this.cur = this.q.shift()), ev = it.ev, p = (this.o.persona && this.o.persona(ev)) || {};
    this.showSpeaking(ev); if (this.det) this.det.setAgentSpeaking(true, this.clock);
    const fin = () => { if (it.fin) return; it.fin = true; clearTimeout(it.tm); if (it.cancelled) return; this.cur = null; if (this.q.length) return this.pump(); this.speechDone(); };
    if (!("speechSynthesis" in window)) { it.tm = setTimeout(fin, Math.min(6000, ev.text.length * 55)); this.markAudible(); return; }
    const u = new SpeechSynthesisUtterance(ev.text), sp = this.env.speaker, v = sp && sp.pick ? sp.pick(this.o.lang, p.idx || 0) : null;
    if (v) u.voice = v; u.lang = v ? v.lang : this.o.lang; u.pitch = p.pitch || 1; u.rate = p.rate || 1;
    u.onstart = () => this.markAudible(); u.onboundary = (e) => { it.cursor = e.charIndex || it.cursor; }; u.onend = fin; u.onerror = fin;
    it.tm = setTimeout(fin, ev.text.length * 90 + 4000); it.u = u; speechSynthesis.speak(u);
  }
  speechDone() { // let the room go quiet for a moment so the tail of the voice is not mistaken for the candidate
    setTimeout(() => { if (this.cur || this.q.length || this.closed) return; if (this.det) this.det.setAgentSpeaking(false, this.clock); this.ui.speaking(false); this.env.meter.mute = false; this.markAgentDone(); this.send({ type: "agent.done" }); }, 250);
  }
  cancelSpeech() { const c = this.cur; this.q.forEach((x) => (x.cancelled = true)); this.q = []; if (c) { c.cancelled = true; clearTimeout(c.tm); this.cur = null; } try { speechSynthesis.cancel(); } catch {} this.ui.speaking(false); this.env.meter.mute = false; if (this.det) this.det.setAgentSpeaking(false, this.clock); }
  // The candidate talked over the interviewer (browser mode; in stream mode the server does this).
  onBarge() {
    const items = [], c = this.cur;
    if (c) { const len = Math.max(1, c.ev.text.length); items.push({ id: c.ev.id, fraction: Math.min(0.99, c.cursor / len) }); }
    this.q.forEach((x) => items.push({ id: x.ev.id, fraction: 0 }));
    this.cancelSpeech(); this.stats.bargeIns++; this.send({ type: "agent.spoken", items });
  }
  // ---------- control ----------
  // ---------- time to first talk (ttftMs): interviewer audio finished (or agent.done) -> first voiced frame from the candidate ----------
  markAgentDone() { this.agentDoneAt = performance.now(); this.firstSpeechAt = 0; }
  takeTtft() { const v = this.agentDoneAt && this.firstSpeechAt ? Math.round(this.firstSpeechAt - this.agentDoneAt) : null; this.agentDoneAt = 0; this.firstSpeechAt = 0; if (v != null && v >= 0) { this.stats.ttfts.push(v); return v; } return null; }
  reportTtft() { const v = this.takeTtft(); if (v != null) this.send({ type: "client.metric", name: "ttft_ms", value: v }); } // stream mode: the server owns turn.end, so the metric goes alongside it
  // The server froze the interview for the meta-coach (coach.freeze); this tells it to carry on with the next question.
  resumeCoach() { this.frozen = false; if (this.det) this.det.reset(); this.send({ type: "coach.resume" }); }
  feedback(rating, note = "") { if (this.lastAgentId != null) this.send({ type: "feedback", id: this.lastAgentId, rating, note }); }
  end() { this.send({ type: "session.end" }); }
  finish(result, why) {
    if (this.closed) return; this.closed = true; this.dispose();
    this._res({ result, why, stats: this.stats });
  }
  dispose() {
    this.closed = true; this.ui.onTyped = null;
    try { this.speech && this.speech.stop(); } catch {} try { speechSynthesis.cancel(); } catch {}
    try { this.cap && (this.cap.port.onmessage = null, this.cap.disconnect()); this.src && this.src.disconnect(); this.play && this.play.disconnect(); } catch {}
    try { this.ctx && this.ctx.close(); } catch {} try { this.ws && this.ws.close(); } catch {}
    this.env.meter.mute = false;
  }
  stop() { if (!this.closed) { this.closed = true; this.dispose(); this._res({ result: null, why: "aborted", stats: this.stats }); } }
}
