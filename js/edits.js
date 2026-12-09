// The cuts: stretches of the original recording to leave out. Kept as a
// sorted list of non-overlapping intervals; adding one that touches others
// merges them, and restoring a range subtracts it. Nothing here touches the
// audio: playback and export read `kept()`.
//
// Whether a found item ("um" at 1:23) is cut is worked out from coverage,
// not stored, so a cut made any way at all (by hand, in bulk, by dragging a
// handle) shows up on every item it covers.
//
// Pure: no DOM.

let nextId = 1;

export class Edits {
  constructor(duration) {
    this.duration = duration;
    this.cuts = [];
    this.undoStack = [];
    this.redoStack = [];
    this.listeners = new Set();
  }

  onChange(fn) { this.listeners.add(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  snapshot() { return this.cuts.map((c) => ({ start: c.start, end: c.end })); }

  restore(list) {
    this.cuts = list.map((c) => ({ id: nextId++, start: c.start, end: c.end }));
  }

  // Call before a change; one user action is one undo step.
  checkpoint() {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  undo() {
    if (!this.undoStack.length) return false;
    this.redoStack.push(this.snapshot());
    this.restore(this.undoStack.pop());
    this.emit();
    return true;
  }

  redo() {
    if (!this.redoStack.length) return false;
    this.undoStack.push(this.snapshot());
    this.restore(this.redoStack.pop());
    this.emit();
    return true;
  }

  clamp(t) { return Math.max(0, Math.min(this.duration, t)); }

  // Add [start, end). Returns the cut that now holds it.
  add(start, end, { record = true, silent = false } = {}) {
    start = this.clamp(start); end = this.clamp(end);
    if (end - start < 0.005) return null;
    if (record) this.checkpoint();
    const keep = [];
    let s = start, e = end;
    for (const c of this.cuts) {
      if (c.end < s || c.start > e) keep.push(c);
      else { s = Math.min(s, c.start); e = Math.max(e, c.end); }
    }
    const cut = { id: nextId++, start: s, end: e };
    keep.push(cut);
    keep.sort((a, b) => a.start - b.start);
    this.cuts = keep;
    if (!silent) this.emit();
    return cut;
  }

  // Put [start, end) back.
  subtract(start, end, { record = true, silent = false } = {}) {
    if (record) this.checkpoint();
    const out = [];
    for (const c of this.cuts) {
      if (c.end <= start || c.start >= end) { out.push(c); continue; }
      if (c.start < start - 0.005) out.push({ id: nextId++, start: c.start, end: start });
      if (c.end > end + 0.005) out.push({ id: nextId++, start: end, end: c.end });
    }
    this.cuts = out;
    if (!silent) this.emit();
  }

  remove(id) {
    const c = this.cuts.find((x) => x.id === id);
    if (!c) return;
    this.checkpoint();
    this.cuts = this.cuts.filter((x) => x !== c);
    this.emit();
  }

  // Move one cut's edges (a handle drag). Never past its neighbours.
  setBounds(id, start, end) {
    const i = this.cuts.findIndex((x) => x.id === id);
    if (i === -1) return;
    const lo = i > 0 ? this.cuts[i - 1].end : 0;
    const hi = i + 1 < this.cuts.length ? this.cuts[i + 1].start : this.duration;
    const c = this.cuts[i];
    c.start = Math.max(lo, Math.min(start, end - 0.01));
    c.end = Math.min(hi, Math.max(end, c.start + 0.01));
    this.emit();
  }

  byId(id) { return this.cuts.find((c) => c.id === id) || null; }

  cutAt(t) { return this.cuts.find((c) => t >= c.start && t < c.end) || null; }

  // Seconds of [start, end) that are cut.
  covered(start, end) {
    let sum = 0;
    for (const c of this.cuts) {
      if (c.end <= start) continue;
      if (c.start >= end) break;
      sum += Math.min(end, c.end) - Math.max(start, c.start);
    }
    return sum;
  }

  totalCut() { return this.cuts.reduce((s, c) => s + c.end - c.start, 0); }

  // The parts that play, in [from, to).
  kept(from = 0, to = this.duration) {
    const out = [];
    let t = from;
    for (const c of this.cuts) {
      if (c.end <= t) continue;
      if (c.start >= to) break;
      if (c.start > t) out.push({ start: t, end: c.start });
      t = Math.max(t, c.end);
    }
    if (t < to) out.push({ start: t, end: to });
    return out;
  }

  // Original time -> time in the edited result.
  toEdited(t) {
    let shift = 0;
    for (const c of this.cuts) {
      if (c.start >= t) break;
      shift += Math.min(t, c.end) - c.start;
    }
    return t - shift;
  }

  editedDuration() { return this.duration - this.totalCut(); }
}
