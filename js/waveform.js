// The two waveform strips. The overview shows the whole episode with every
// found spot and cut, and a box for the part shown below. The detail view is
// where editing happens: drag across it to select, drag a cut's handles to
// move its edges, click to move the playhead.
//
// Loudness is drawn on a dB scale, not linear: on a linear scale the room
// noise and the silence threshold would be a flat line at zero, and the
// threshold is the thing worth seeing.

import { app, emit, on, setView, category, itemStatus, fmtTime, threshold, itemByKey } from './app.js';

const CUT = '#ff3d7f';

// In the vertical layout time runs down the screen instead of across. The
// drawing code is written for "time along x"; for vertical it gets a
// transform that swaps x and y, and only text is drawn separately (upright).
const vertical = () => app.settings.layout === 'vertical';

// Pointer position along the time axis, the axis's length, and across it.
function axisPos(canvas, e) {
  const r = canvas.getBoundingClientRect();
  return vertical()
    ? { pos: e.clientY - r.top, len: r.height, cross: e.clientX - r.left }
    : { pos: e.clientX - r.left, len: r.width, cross: e.clientY - r.top };
}
const HANDLE_PX = 7;

function dbScale() {
  const lo = Math.min(-80, Math.floor((app.levels?.floor ?? -80) - 6));
  return { lo, hi: 0 };
}

// Null while the canvas has no size (the editor is hidden while an episode
// loads): drawing then would make zero-sized canvases, which throw.
function setupCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const g = canvas.getContext('2d');
  if (vertical()) {
    g.setTransform(0, dpr, dpr, 0, 0, 0); // logical x -> down, y -> right
    return { g, w: r.height, h: r.width, dpr };
  }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, w: r.width, h: r.height, dpr };
}

// Max over a span of frames, for drawing.
function spanMax(arr, a, b) {
  a = Math.max(0, a | 0); b = Math.min(arr.length, Math.max(a + 1, b | 0));
  let m = -Infinity;
  for (let i = a; i < b; i++) if (arr[i] > m) m = arr[i];
  return m;
}

function drawWave(g, x0, w, top, h, t0, t1, alphaFor) {
  const env = app.env;
  const { lo, hi } = dbScale();
  const mid = top + h / 2;
  const fpp = (t1 - t0) / env.hop / w; // frames per pixel
  const yOf = (db) => Math.max(0, Math.min(1, (db - lo) / (hi - lo))) * (h / 2);
  for (let px = 0; px < w; px++) {
    const fa = (t0 / env.hop) + px * fpp, fb = fa + Math.max(1, fpp);
    const pk = spanMax(env.peak, fa, fb);
    const rms = spanMax(env.db, fa, fb);
    const pkDb = pk > 0 ? 20 * Math.log10(pk) : lo;
    const a = alphaFor ? alphaFor(t0 + (px + 0.5) * (t1 - t0) / w) : 1;
    const yp = yOf(pkDb), yr = yOf(rms);
    g.globalAlpha = a;
    g.fillStyle = '#ffb3cd';
    g.fillRect(x0 + px, mid - yp, 1, yp * 2 || 1);
    g.fillStyle = '#3355ff';
    g.fillRect(x0 + px, mid - yr, 1, yr * 2 || 1);
  }
  g.globalAlpha = 1;
}

let hatch = null;
function hatchPattern(g) {
  if (hatch) return hatch;
  const c = document.createElement('canvas');
  c.width = c.height = 8;
  const x = c.getContext('2d');
  x.strokeStyle = 'rgba(255,61,127,0.55)';
  x.lineWidth = 1.5;
  x.beginPath(); x.moveTo(0, 8); x.lineTo(8, 0); x.stroke();
  hatch = g.createPattern(c, 'repeat');
  return hatch;
}

// ── Overview ───────────────────────────────────────────────────────────

export class Overview {
  constructor(canvas) {
    this.canvas = canvas;
    this.cache = null;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    for (const ev of ['analysis', 'edits', 'view', 'level', 'settings', 'current']) on(ev, () => this.draw());
    window.addEventListener('resize', () => { this.cache = null; this.draw(); });
  }

  tOf(e) {
    const a = axisPos(this.canvas, e);
    return Math.max(0, Math.min(app.duration, a.pos / a.len * app.duration));
  }

  down(e) {
    if (!app.env) return;
    this.canvas.setPointerCapture(e.pointerId);
    const span = app.view.end - app.view.start;
    const t = this.tOf(e);
    const inside = t >= app.view.start && t <= app.view.end;
    const grab = inside ? t - app.view.start : span / 2;
    const move = (ev) => { const tt = this.tOf(ev); setView(tt - grab, tt - grab + span); };
    move(e);
    const up = () => { this.canvas.removeEventListener('pointermove', move); this.canvas.removeEventListener('pointerup', up); };
    this.canvas.addEventListener('pointermove', move);
    this.canvas.addEventListener('pointerup', up);
  }

  draw() {
    if (!app.env) return;
    const cv = setupCanvas(this.canvas);
    if (!cv) return;
    const { g, w, h } = cv;
    const D = app.duration;
    const x = (t) => t / D * w;
    // The waveform itself only changes with the file; cache it.
    const V = vertical();
    if (!this.cache || this.cache.w !== w || this.cache.h !== h || this.cache.lo !== dbScale().lo || this.cache.V !== V) {
      const off = document.createElement('canvas');
      off.width = this.canvas.width; off.height = this.canvas.height;
      const og = off.getContext('2d');
      og.setTransform(g.getTransform());
      drawWave(og, 0, Math.round(w), 10, h - 12, 0, D);
      this.cache = { canvas: off, w, h, lo: dbScale().lo, V };
    }
    g.clearRect(0, 0, w, h);
    g.fillStyle = '#f4efe4'; g.fillRect(0, 0, w, h);
    // Copied pixel for pixel: under the swapped transform it would flip.
    g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(this.cache.canvas, 0, 0); g.restore();

    // Cuts
    for (const c of app.edits.cuts) {
      g.fillStyle = 'rgba(255,61,127,0.4)';
      g.fillRect(x(c.start), 10, Math.max(1, x(c.end) - x(c.start)), h - 12);
    }
    // Found spots as ticks along the top
    for (const cat of app.categories) {
      if (!cat.show) continue;
      g.fillStyle = cat.color;
      for (const it of cat.items) {
        const st = itemStatus(it);
        g.globalAlpha = st === 'skipped' ? 0.25 : st === 'open' ? 1 : 0.45;
        g.fillRect(x(it.start), 1, Math.max(2, x(it.end) - x(it.start)), 7);
      }
    }
    g.globalAlpha = 1;

    // Levelling gain
    if (app.settings.level.enabled && app.level) {
      const gain = app.level.gain, n = gain.length;
      const mid = 10 + (h - 12) / 2;
      g.strokeStyle = '#00a88f'; g.lineWidth = 1.5;
      g.beginPath();
      for (let px = 0; px <= w; px += 2) {
        const v = gain[Math.min(n - 1, Math.floor(px / w * n))];
        const db = 20 * Math.log10(v);
        const y = mid - Math.max(-1, Math.min(1, db / 12)) * (h - 12) / 2;
        px ? g.lineTo(px, y) : g.moveTo(px, y);
      }
      g.stroke();
    }

    // View box
    const vx = x(app.view.start), vw = Math.max(3, x(app.view.end) - vx);
    g.fillStyle = 'rgba(255,201,60,0.25)';
    g.fillRect(vx, 0, vw, h);
    g.strokeStyle = '#161616'; g.lineWidth = 1.5;
    g.strokeRect(vx + 0.75, 0.75, vw - 1.5, h - 1.5);
    this.drawPlayhead(g, w, h);
  }

  drawPlayhead(g, w, h) {
    const t = app.player.position() ?? app.playhead;
    const px = t / app.duration * w;
    g.fillStyle = '#161616';
    g.fillRect(px - 0.75, 0, 1.5, h);
  }
}

// ── Detail view ────────────────────────────────────────────────────────

export class Detail {
  constructor(canvas, tip) {
    this.canvas = canvas;
    this.tip = tip;
    this.hoverT = null;
    this.drag = null;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.hover(e));
    canvas.addEventListener('pointerleave', () => { this.hoverT = null; this.tip.hidden = true; this.draw(); });
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    for (const ev of ['analysis', 'edits', 'view', 'level', 'settings', 'selection', 'current']) on(ev, () => this.draw());
    window.addEventListener('resize', () => this.draw());
  }

  get w() { const r = this.canvas.getBoundingClientRect(); return vertical() ? r.height : r.width; }
  xOf(t) { return (t - app.view.start) / (app.view.end - app.view.start) * this.w; }
  tOf(e) {
    const a = axisPos(this.canvas, e);
    return app.view.start + a.pos / a.len * (app.view.end - app.view.start);
  }

  hit(e) {
    const px = axisPos(this.canvas, e).pos;
    for (const c of app.edits.cuts) {
      if (c.end < app.view.start || c.start > app.view.end) continue;
      const xs = this.xOf(c.start), xe = this.xOf(c.end);
      if (Math.abs(px - xs) <= HANDLE_PX) return { type: 'handle', cut: c, edge: 'start' };
      if (Math.abs(px - xe) <= HANDLE_PX) return { type: 'handle', cut: c, edge: 'end' };
    }
    if (app.selection) {
      const xs = this.xOf(app.selection.start), xe = this.xOf(app.selection.end);
      if (Math.abs(px - xs) <= HANDLE_PX) return { type: 'sel', edge: 'start' };
      if (Math.abs(px - xe) <= HANDLE_PX) return { type: 'sel', edge: 'end' };
    }
    const t = this.tOf(e);
    const c = app.edits.cutAt(t);
    if (c) return { type: 'cut', cut: c };
    return { type: 'none', t };
  }

  hover(e) {
    if (!app.env) return;
    this.hoverT = this.tOf(e);
    if (!this.drag) {
      const h = this.hit(e);
      this.canvas.style.cursor = h.type === 'handle' || h.type === 'sel' ? 'ew-resize' : h.type === 'cut' ? 'pointer' : 'text';
    }
    const ap = axisPos(this.canvas, e);
    this.tip.hidden = false;
    if (vertical()) { this.tip.style.left = '6px'; this.tip.style.top = `${ap.pos + 12}px`; }
    else { this.tip.style.top = ''; this.tip.style.left = `${ap.pos + 10}px`; }
    let txt = fmtTime(this.hoverT, true);
    const item = this.itemAt(this.hoverT);
    if (item) txt += ` · ${category(item.cat)?.name ?? ''}`;
    this.tip.textContent = txt;
    this.draw();
  }

  itemAt(t) {
    for (const cat of app.categories) {
      if (!cat.show) continue;
      for (const it of cat.items) if (t >= it.start && t <= it.end) return it;
    }
    return null;
  }

  down(e) {
    if (!app.env || e.button !== 0) return;
    e.preventDefault();
    this.canvas.setPointerCapture(e.pointerId);
    const h = this.hit(e);
    const x0 = axisPos(this.canvas, e).pos;
    if (h.type === 'handle') {
      app.selectedCut = h.cut.id;
      app.edits.checkpoint();
      this.drag = { kind: 'handle', id: h.cut.id, edge: h.edge };
      emit('selection');
    } else if (h.type === 'sel') {
      this.drag = { kind: 'sel', edge: h.edge };
    } else if (h.type === 'cut') {
      app.selectedCut = h.cut.id;
      app.selection = null;
      this.drag = { kind: 'click-cut' };
      emit('selection');
    } else {
      this.drag = { kind: 'select', t0: h.t, x0 };
    }
    const move = (ev) => {
      const t = Math.max(0, Math.min(app.duration, this.tOf(ev)));
      const d = this.drag;
      if (!d) return;
      if (d.kind === 'handle') {
        const c = app.edits.byId(d.id);
        if (!c) return;
        if (d.edge === 'start') app.edits.setBounds(c.id, t, c.end);
        else app.edits.setBounds(c.id, c.start, t);
      } else if (d.kind === 'sel' && app.selection) {
        const s = app.selection;
        if (d.edge === 'start') app.selection = { start: Math.min(t, s.end - 0.01), end: s.end };
        else app.selection = { start: s.start, end: Math.max(t, s.start + 0.01) };
        emit('selection');
      } else if (d.kind === 'select' && Math.abs(axisPos(this.canvas, ev).pos - d.x0) > 3) {
        app.selection = { start: Math.min(d.t0, t), end: Math.max(d.t0, t) };
        app.selectedCut = null;
        emit('selection');
      }
      this.edgeScroll(ev);
    };
    const up = (ev) => {
      this.canvas.removeEventListener('pointermove', move);
      this.canvas.removeEventListener('pointerup', up);
      cancelAnimationFrame(this.scrollRaf);
      const d = this.drag;
      this.drag = null;
      if (d?.kind === 'select' && Math.abs(axisPos(this.canvas, ev).pos - d.x0) <= 3) {
        // A click: move the playhead; clicking a found spot makes it current.
        app.selection = null;
        app.selectedCut = null;
        app.playhead = Math.max(0, Math.min(app.duration, d.t0));
        const it = this.itemAt(d.t0);
        if (it) { app.current = it.key; app.activeCat = it.cat; emit('current'); }
        if (app.player.playing) emit('seek');
        emit('selection');
      }
      if (d?.kind === 'handle') { app.edits.emit(); }
    };
    this.canvas.addEventListener('pointermove', move);
    this.canvas.addEventListener('pointerup', up);
  }

  // Dragging near either edge scrolls the view.
  edgeScroll(ev) {
    const { pos: px, len } = axisPos(this.canvas, ev);
    cancelAnimationFrame(this.scrollRaf);
    const zone = 24;
    const dir = px < zone ? -1 : px > len - zone ? 1 : 0;
    if (!dir) return;
    const span = app.view.end - app.view.start;
    const stepT = span * 0.02 * dir;
    this.scrollRaf = requestAnimationFrame(() => {
      setView(app.view.start + stepT, app.view.end + stepT);
      this.canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: ev.clientX, clientY: ev.clientY, pointerId: ev.pointerId }));
    });
  }

  wheel(e) {
    if (!app.env) return;
    e.preventDefault();
    const span = app.view.end - app.view.start;
    if (e.ctrlKey || e.metaKey) {
      const t = this.tOf(e);
      const k = Math.exp(e.deltaY * 0.0025);
      const ns = Math.max(1.5, Math.min(app.duration, span * k));
      const f = (t - app.view.start) / span;
      setView(t - f * ns, t - f * ns + ns);
    } else {
      const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * span / 900;
      setView(app.view.start + d, app.view.end + d);
    }
  }

  zoom(k) {
    const span = app.view.end - app.view.start;
    const mid = (app.view.start + app.view.end) / 2;
    const ns = Math.max(1.5, Math.min(app.duration, span * k));
    setView(mid - ns / 2, mid + ns / 2);
  }

  draw() {
    if (!app.env) return;
    const cv = setupCanvas(this.canvas);
    if (!cv) return;
    const { g, w, h, dpr } = cv;
    const V = vertical();
    // Upright text at a point given in time-axis coordinates. In vertical,
    // `along` is where the text's top sits and `cross` its left edge.
    const text = (str, along, cross) => {
      if (!V) { g.fillText(str, along, cross); return; }
      g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.textBaseline = 'top';
      g.fillText(str, cross, along); g.restore();
    };
    const { start: t0, end: t1 } = app.view;
    const x = (t) => (t - t0) / (t1 - t0) * w;
    const wordsH = app.words.length ? (V ? 86 : 22) : 0;
    const top = 14, waveH = h - top - wordsH - 4;

    g.clearRect(0, 0, w, h);
    g.fillStyle = '#fffbf2'; g.fillRect(0, 0, w, h);

    // Found spots: a band behind the wave and a bar on top.
    const cur = itemByKey(app.current);
    for (const cat of app.categories) {
      if (!cat.show) continue;
      for (const it of cat.items) {
        if (it.end < t0 || it.start > t1) continue;
        const st = itemStatus(it);
        const xs = x(it.start), xw = Math.max(2, x(it.end) - xs);
        g.fillStyle = cat.color;
        g.globalAlpha = it === cur ? 0.22 : st === 'skipped' ? 0.04 : 0.1;
        g.fillRect(xs, top, xw, waveH);
        g.globalAlpha = st === 'skipped' ? 0.3 : 1;
        g.fillRect(xs, 2, xw, 8);
        g.globalAlpha = 1;
        if (it === cur) { g.strokeStyle = cat.color; g.lineWidth = 2; g.strokeRect(xs, 1, xw, top + waveH - 1); }
      }
    }

    // Time grid
    const span = t1 - t0;
    const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const gridStep = steps.find((s) => span / s <= 12) ?? 1200;
    g.fillStyle = '#7a7a7a'; g.font = '10px "Space Grotesk", system-ui, sans-serif';
    for (let t = Math.ceil(t0 / gridStep) * gridStep; t <= t1; t += gridStep) {
      const px = Math.round(x(t)) + 0.5;
      g.fillStyle = '#ece4d2'; g.fillRect(px, top, 1, waveH);
      g.fillStyle = '#7a7a7a';
      V ? text(fmtTime(t, gridStep < 1), px + 2, top + 2) : text(fmtTime(t, gridStep < 1), px + 3, top + 10);
    }

    // Wave, dimmed where cut
    drawWave(g, 0, Math.round(w), top, waveH, t0, t1, (t) => (app.edits.cutAt(t) ? 0.35 : 1));

    // Silence threshold
    const { lo, hi } = dbScale();
    const th = threshold();
    const ty = Math.max(0, Math.min(1, (th - lo) / (hi - lo))) * waveH / 2;
    const mid = top + waveH / 2;
    g.setLineDash([4, 4]); g.strokeStyle = 'rgba(0,168,143,0.9)'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, mid - ty); g.lineTo(w, mid - ty); g.moveTo(0, mid + ty); g.lineTo(w, mid + ty); g.stroke();
    g.setLineDash([]);

    // Cuts with handles
    for (const c of app.edits.cuts) {
      if (c.end < t0 || c.start > t1) continue;
      const xs = x(c.start), xe = x(c.end);
      const sel = c.id === app.selectedCut;
      g.fillStyle = hatchPattern(g);
      g.fillRect(xs, top, xe - xs, waveH);
      g.fillStyle = sel ? 'rgba(255,61,127,0.18)' : 'rgba(255,61,127,0.1)';
      g.fillRect(xs, top, xe - xs, waveH);
      for (const hx of [xs, xe]) {
        g.fillStyle = CUT;
        g.fillRect(hx - 1, top, 2, waveH);
        // The grip
        g.fillRect(hx - 4, mid - 14, 8, 28);
        g.fillStyle = '#fffbf2';
        g.fillRect(hx - 1.5, mid - 8, 1, 16);
        g.fillRect(hx + 0.5, mid - 8, 1, 16);
      }
      if (xe - xs > (V ? 16 : 46)) {
        g.fillStyle = CUT; g.font = '600 10px "Space Grotesk", system-ui, sans-serif';
        const label = `cut ${(c.end - c.start).toFixed(2)}s`;
        V ? text(label, xs + 3, top + waveH - 48) : text(label, xs + 6, top + waveH - 6);
      }
    }

    // Selection
    if (app.selection) {
      const xs = x(app.selection.start), xe = x(app.selection.end);
      g.fillStyle = 'rgba(255,201,60,0.35)';
      g.fillRect(xs, top, xe - xs, waveH);
      g.fillStyle = '#161616';
      for (const hx of [xs, xe]) { g.fillRect(hx - 1, top, 2, waveH); g.fillRect(hx - 4, mid - 10, 8, 20); }
    }

    // Words along the bottom
    if (wordsH) {
      const y = h - wordsH;
      g.fillStyle = '#f4efe4'; g.fillRect(0, y, w, wordsH);
      g.font = V ? '11.5px "Space Grotesk", system-ui, sans-serif' : '12px "Space Grotesk", system-ui, sans-serif';
      let lastRight = -Infinity;
      const catColor = new Map();
      for (const cat of app.categories) if (cat.kind === 'word' && cat.show) for (const it of cat.items) for (let k = it.first; k <= it.last; k++) catColor.set(k, cat.color);
      // binary search first visible word
      let lo2 = 0, hi2 = app.words.length;
      while (lo2 < hi2) { const m = (lo2 + hi2) >> 1; if ((app.words[m].end ?? app.words[m].start) < t0) lo2 = m + 1; else hi2 = m; }
      for (let k = lo2; k < app.words.length; k++) {
        const wd = app.words[k];
        if (wd.start > t1) break;
        const xs = x(wd.start), xe = x(wd.end ?? wd.start + 0.2);
        const col = catColor.get(k);
        const cut = app.edits.cutAt((wd.start + (wd.end ?? wd.start)) / 2);
        if (col) { g.fillStyle = col; g.globalAlpha = 0.25; g.fillRect(xs, y + 2, Math.max(2, xe - xs), wordsH - 4); g.globalAlpha = 1; }
        g.fillStyle = '#cfc6b4'; g.fillRect(xs, y + 2, 1, wordsH - 4);
        const tw = g.measureText(wd.text).width;
        // How much of the time axis the label takes: its width across, or
        // one line of text down.
        const extent = V ? 13 : tw;
        if (xs + 3 > lastRight + (V ? 1 : 4)) {
          g.fillStyle = cut ? '#aaa' : '#161616';
          if (V) {
            text(wd.text, xs + 1, y + 5);
            if (cut) { g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillRect(y + 5, xs + 7, Math.min(tw, wordsH - 8), 1); g.restore(); }
          } else {
            text(wd.text, xs + 3, y + 15);
            if (cut) g.fillRect(xs + 3, y + 11, tw, 1);
          }
          lastRight = xs + 3 + extent;
        }
      }
    }

    // Hover and playhead
    if (this.hoverT != null && !this.drag) {
      g.fillStyle = 'rgba(0,0,0,0.25)';
      g.fillRect(x(this.hoverT), 0, 1, h);
    }
    const pt = app.player.position() ?? app.playhead;
    if (pt >= t0 && pt <= t1) {
      const px = x(pt);
      g.fillStyle = '#161616'; g.fillRect(px - 1, 0, 2, h);
      g.beginPath(); g.moveTo(px - 5, 0); g.lineTo(px + 5, 0); g.lineTo(px, 6); g.fill();
    }
  }
}
