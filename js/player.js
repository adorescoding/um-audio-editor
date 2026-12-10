// Playback through Web Audio, so the edit can be heard as it will export:
// cuts skipped with the same crossfade, levelling applied.
//
// The audio is never held whole (see source.js). Playing decodes about a
// second at a time from the file, a couple of seconds ahead of what is
// being heard, and each piece is let go once it has played. Starting
// anywhere costs one short decode, so play begins almost at once.

import { DEFAULT_XFADE } from './export.js';

const BLOCK = 1.0;       // seconds decoded per piece
const LOOKAHEAD = 2.5;   // seconds kept decoded ahead of the speaker

export class Player {
  constructor() {
    this.ctx = null;
    this.source = null;
    this.playing = false;
    this.scheduled = [];   // { src, ctxStart, origStart, dur }
    this.timer = null;
    this.onEnd = null;
    this.gain = null;      // per-frame level gain, or null
    this.hop = 0.01;
    this.volume = 1;
    this.gen = 0;          // bumped on every play/stop, so stale decodes are dropped
  }

  // One context, at the recording's own sample rate where the browser allows
  // it, so pieces join sample for sample with no resampling at the seams.
  ensureContext(sampleRate = this.source?.sampleRate) {
    if (this.ctx && sampleRate && this.ctx.sampleRate !== sampleRate && !this.fixedRate) {
      this.ctx.close();
      this.ctx = null;
    }
    if (!this.ctx) {
      try { this.ctx = new AudioContext(sampleRate ? { sampleRate } : undefined); this.fixedRate = false; }
      catch { this.ctx = new AudioContext(); this.fixedRate = true; }
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  setVolume(v) {
    this.volume = v;
    if (this.master) this.master.gain.value = v;
  }

  // segments: [{start, end}] in original time, played back to back.
  play(segments, { xfade = DEFAULT_XFADE, onEnd } = {}) {
    this.stop(false);
    const src = this.source;
    if (!src) return;
    const sr = src.sampleRate;
    this.segs = segments
      .map((s) => ({ a: Math.max(0, Math.round(s.start * sr)), b: Math.min(src.length, Math.round(s.end * sr)) }))
      .filter((s) => s.b - s.a > sr * 0.001);
    if (!this.segs.length) return;
    this.ensureContext();
    this.xfade = xfade;
    this.k = 0;                        // segment being read
    this.p = this.segs[0].a;           // next sample to read in it
    this.cursor = null;                // context time the next piece starts at
    this.startPos = this.segs[0].a / sr;
    this.playing = true;
    this.busy = false;
    this.onEnd = onEnd || null;
    const gen = ++this.gen;
    this.timer = setInterval(() => this.pump(gen), 100);
    this.pump(gen);
  }

  async pump(gen) {
    if (gen !== this.gen || this.busy) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    this.scheduled = this.scheduled.filter((s) => s.ctxStart + s.dur + 0.1 > now);
    if (this.k >= this.segs.length) {
      if (now >= this.cursor) {
        const cb = this.onEnd;
        this.stop(false);
        if (cb) cb();
      }
      return;
    }
    if (this.cursor != null && this.cursor > now + LOOKAHEAD) return;

    this.busy = true;
    try {
      while (gen === this.gen && this.k < this.segs.length && (this.cursor == null || this.cursor <= this.ctx.currentTime + LOOKAHEAD)) {
        await this.next(gen);
      }
    } catch (e) {
      console.error('Playback failed:', e);
      if (gen === this.gen) { const cb = this.onEnd; this.stop(false); if (cb) cb(); }
    } finally {
      if (gen === this.gen) this.busy = false;
    }
  }

  // Decode and schedule the next piece.
  async next(gen) {
    const src = this.source, sr = src.sampleRate, ctx = this.ctx;
    const k = this.k, seg = this.segs[k];
    const a = this.p;
    const left = seg.b - a;
    const n = left <= BLOCK * 1.5 * sr ? left : Math.round(BLOCK * sr);
    const segStart = a === seg.a, segEnd = a + n >= seg.b;
    const isLastSeg = k === this.segs.length - 1;
    const xf = Math.min(Math.round(this.xfade * sr), Math.floor((seg.b - seg.a) / 2));
    // Equal-power fades: in at every join, out into the cut (the fade-out
    // runs on past the segment's end, as in the export).
    const fadeIn = segStart && k > 0 ? xf : 0;
    const tail = segEnd && !isLastSeg ? Math.min(xf, src.length - seg.b) : 0;

    const data = await src.read(a, a + n + tail);
    if (gen !== this.gen) return;

    if (segEnd) { this.k++; this.p = this.segs[this.k]?.a; } else this.p = a + n;

    const buf = ctx.createBuffer(data.length, n + tail, sr);
    data.forEach((d, c) => buf.copyToChannel(d, c));
    const node = ctx.createBufferSource();
    node.buffer = buf;
    const fade = ctx.createGain();
    const level = ctx.createGain();
    node.connect(fade).connect(level).connect(this.master);

    const now = ctx.currentTime;
    // First piece, or decoding fell behind: start a hair from now.
    if (this.cursor == null || this.cursor < now + 0.01) this.cursor = now + 0.04;
    const t0 = this.cursor, dur = n / sr;

    const curveN = 16;
    if (fadeIn > 0) {
      const curve = new Float32Array(curveN);
      for (let i = 0; i < curveN; i++) curve[i] = Math.sin(i / (curveN - 1) * Math.PI / 2);
      fade.gain.setValueCurveAtTime(curve, t0, fadeIn / sr);
    }
    if (tail > 0) {
      const curve = new Float32Array(curveN);
      for (let i = 0; i < curveN; i++) curve[i] = Math.cos(i / (curveN - 1) * Math.PI / 2);
      fade.gain.setValueCurveAtTime(curve, t0 + dur, tail / sr);
    }
    if (this.gain) {
      const span = (n + tail) / sr, start = a / sr;
      const fa = Math.max(0, Math.floor(start / this.hop));
      const fb = Math.min(this.gain.length - 1, Math.ceil((start + span) / this.hop));
      if (fb - fa >= 1) level.gain.setValueCurveAtTime(this.gain.slice(fa, fb + 1), t0, span);
      else level.gain.value = this.gain[fa] ?? 1;
    }

    node.start(t0);
    this.scheduled.push({ src: node, ctxStart: t0, origStart: a / sr, dur });
    this.cursor = t0 + dur;
  }

  // Where in the original recording playback is now, or null.
  position() {
    if (!this.playing || !this.ctx) return null;
    const now = this.ctx.currentTime;
    let best = null;
    for (const s of this.scheduled) {
      if (now >= s.ctxStart && now < s.ctxStart + s.dur) return s.origStart + (now - s.ctxStart);
      if (now >= s.ctxStart) best = s;
    }
    if (best) return best.origStart + Math.min(best.dur, now - best.ctxStart);
    return this.scheduled.length ? this.scheduled[0].origStart : this.startPos;
  }

  stop(fire = false) {
    this.gen++;
    clearInterval(this.timer);
    this.timer = null;
    for (const s of this.scheduled) { try { s.src.stop(); } catch {} s.src.disconnect(); }
    this.scheduled = [];
    this.busy = false;
    const was = this.playing;
    this.playing = false;
    if (fire && was && this.onEnd) this.onEnd();
  }
}
