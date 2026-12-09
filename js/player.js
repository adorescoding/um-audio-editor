// Playback through Web Audio, so the edit can be heard as it will export:
// cuts skipped with the same crossfade, levelling applied. Segments are
// scheduled a second ahead of time rather than all at once, so playing an
// hour-long episode doesn't queue thousands of nodes.

import { DEFAULT_XFADE } from './export.js';

const LOOKAHEAD = 1.0;

export class Player {
  constructor() {
    this.ctx = null;
    this.buffer = null;
    this.playing = false;
    this.scheduled = [];   // { src, ctxStart, origStart, dur }
    this.queue = [];       // segments not yet scheduled
    this.timer = null;
    this.onEnd = null;
    this.gain = null;      // per-frame level gain, or null
    this.hop = 0.01;
    this.volume = 1;
  }

  ensureContext() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.master = this.ctx.createGain();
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
    if (!this.buffer || !segments.length) return;
    const ctx = this.ensureContext();
    this.xfade = xfade;
    this.queue = segments.filter((s) => s.end - s.start > 0.001).map((s) => ({ ...s }));
    this.cursor = ctx.currentTime + 0.05;
    this.playing = true;
    this.onEnd = onEnd || null;
    this.pump();
    this.timer = setInterval(() => this.pump(), 100);
  }

  pump() {
    const ctx = this.ctx;
    while (this.queue.length && this.cursor < ctx.currentTime + LOOKAHEAD) {
      const seg = this.queue.shift();
      const isLast = !this.queue.length;
      this.schedule(seg, isLast);
    }
    // Drop finished sources; end when the last has played.
    const now = ctx.currentTime;
    this.scheduled = this.scheduled.filter((s) => s.ctxStart + s.dur + this.xfade + 0.1 > now);
    if (!this.queue.length && now >= this.cursor) {
      const cb = this.onEnd;
      this.stop(false);
      if (cb) cb();
    }
  }

  schedule(seg, isLast) {
    const ctx = this.ctx;
    const dur = seg.end - seg.start;
    const xf = Math.min(this.xfade, dur / 2);
    const tail = isLast ? 0 : Math.min(xf, this.buffer.duration - seg.end);
    const t0 = this.cursor;
    const first = !this.scheduled.length && t0 <= ctx.currentTime + 0.06;

    const src = ctx.createBufferSource();
    src.buffer = this.buffer;
    const fade = ctx.createGain();
    const level = ctx.createGain();
    src.connect(fade).connect(level).connect(this.master);

    // Equal-power fades: in at every join, out into the cut.
    const n = 16;
    if (!first && xf > 0) {
      const curve = new Float32Array(n);
      for (let i = 0; i < n; i++) curve[i] = Math.sin(i / (n - 1) * Math.PI / 2);
      fade.gain.setValueCurveAtTime(curve, t0, xf);
    }
    if (tail > 0) {
      const curve = new Float32Array(n);
      for (let i = 0; i < n; i++) curve[i] = Math.cos(i / (n - 1) * Math.PI / 2);
      fade.gain.setValueCurveAtTime(curve, t0 + dur, tail);
    }

    if (this.gain) {
      const span = dur + tail;
      const fa = Math.max(0, Math.floor(seg.start / this.hop));
      const fb = Math.min(this.gain.length - 1, Math.ceil((seg.start + span) / this.hop));
      if (fb - fa >= 1) {
        level.gain.setValueCurveAtTime(this.gain.slice(fa, fb + 1), t0, span);
      } else level.gain.value = this.gain[fa] ?? 1;
    }

    src.start(t0, seg.start, dur + tail);
    this.scheduled.push({ src, ctxStart: t0, origStart: seg.start, dur });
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
    return this.scheduled.length ? this.scheduled[0].origStart : null;
  }

  stop(fire = false) {
    clearInterval(this.timer);
    this.timer = null;
    for (const s of this.scheduled) { try { s.src.stop(); } catch {} s.src.disconnect(); }
    this.scheduled = [];
    this.queue = [];
    const was = this.playing;
    this.playing = false;
    if (fire && was && this.onEnd) this.onEnd();
  }
}
