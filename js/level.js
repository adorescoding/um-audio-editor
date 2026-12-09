// Even out the volume: cut the recording into chunks, measure how loud the
// talking is in each, and turn each chunk up or down toward the whole
// recording's average. The same idea as Audio Recorder JS's "Even out
// volumes" (src/model/normalize.js there), applied along one file instead of
// across clips.
//
// Loudness is a gated RMS: pauses and room noise are left out of each
// chunk's reading, so a chunk that is mostly silence is not boosted to make
// its hiss as loud as speech. A chunk with too little talking in it to judge
// takes its neighbours' gain.
//
// The result is a gain per envelope frame (10 ms), smoothed so changes ramp
// over about a second, and held down wherever it would push a peak past
// -0.5 dBFS. Playback and export both read it.
//
// Pure: no DOM.

const BLOCK = 0.1;         // seconds per loudness block
const REL_GATE_DB = -15;   // below the chunk's ungated mean: a pause
const PEAK_CEIL = Math.pow(10, -0.5 / 20);

export function planLevel(env, { chunkSeconds = 10, maxBoostDb = 10, maxCutDb = 10, strength = 1, gateDb = -60 }) {
  const hop = env.hop;
  const perBlock = Math.max(1, Math.round(BLOCK / hop));
  const perChunk = Math.max(perBlock, Math.round(chunkSeconds / hop));
  const nChunks = Math.ceil(env.frames / perChunk);
  const absGate = Math.pow(10, gateDb / 10);

  const chunks = [];
  for (let c = 0; c < nChunks; c++) {
    const a = c * perChunk, b = Math.min(env.frames, a + perChunk);
    const blocks = [];
    for (let s = a; s < b; s += perBlock) {
      const e = Math.min(b, s + perBlock);
      let sum = 0;
      for (let f = s; f < e; f++) sum += Math.pow(10, env.db[f] / 10);
      blocks.push(sum / (e - s));
    }
    const loud = blocks.filter((ms) => ms > absGate);
    let db = null, speech = 0;
    if (loud.length) {
      const m1 = loud.reduce((x, y) => x + y, 0) / loud.length;
      const rel = m1 * Math.pow(10, REL_GATE_DB / 10);
      const sp = loud.filter((ms) => ms > rel);
      db = 10 * Math.log10(sp.reduce((x, y) => x + y, 0) / sp.length);
      speech = sp.length * BLOCK;
    }
    chunks.push({ start: a * hop, end: b * hop, db, speech });
  }

  // Only chunks with at least a second of talking count, for the target and
  // for their own gain.
  const judged = chunks.filter((c) => c.db != null && c.speech >= Math.min(1, chunkSeconds / 4));
  if (!judged.length) return null;
  const w = judged.reduce((s, c) => s + c.speech, 0);
  const targetDb = judged.reduce((s, c) => s + c.db * c.speech, 0) / w;

  for (const c of chunks) {
    c.gainDb = judged.includes(c)
      ? Math.max(-maxCutDb, Math.min(maxBoostDb, (targetDb - c.db) * strength))
      : null;
  }
  // Fill unjudged chunks from the nearest judged neighbours.
  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i].gainDb != null) continue;
    let l = i - 1, r = i + 1;
    while (l >= 0 && chunks[l].gainDb == null) l--;
    while (r < chunks.length && chunks[r].gainDb == null) r++;
    const gl = l >= 0 ? chunks[l].gainDb : null, gr = r < chunks.length ? chunks[r].gainDb : null;
    chunks[i].gainDb = gl == null ? gr : gr == null ? gl : (gl + gr) / 2;
    chunks[i].filled = true;
  }

  // Per-frame gain in dB: linear between chunk centres.
  const gdb = new Float32Array(env.frames);
  const centres = chunks.map((c) => (c.start + c.end) / 2 / hop);
  for (let f = 0; f < env.frames; f++) {
    let i = 0;
    // chunks are evenly spaced, so index directly
    i = Math.min(chunks.length - 1, Math.max(0, Math.floor((f - centres[0]) / perChunk)));
    const c0 = chunks[i], c1 = chunks[Math.min(chunks.length - 1, i + 1)];
    const x0 = centres[i], x1 = centres[Math.min(chunks.length - 1, i + 1)];
    const t = x1 > x0 ? Math.max(0, Math.min(1, (f - x0) / (x1 - x0))) : 0;
    gdb[f] = c0.gainDb + (c1.gainDb - c0.gainDb) * t;
  }

  // Linear gain, held under the peak ceiling, then smoothed so the hold
  // ramps in and out instead of ducking one frame.
  const lin = new Float32Array(env.frames);
  for (let f = 0; f < env.frames; f++) {
    let g = Math.pow(10, gdb[f] / 20);
    const pk = env.peak[f];
    if (pk * g > PEAK_CEIL) g = PEAK_CEIL / pk;
    lin[f] = g;
  }
  const held = minFilter(lin, 15);
  const gain = movingAverage(held, 15);
  // The average can lift a held frame back over the ceiling; clamp again.
  for (let f = 0; f < env.frames; f++) {
    const pk = env.peak[f];
    if (pk * gain[f] > PEAK_CEIL) gain[f] = PEAK_CEIL / pk;
  }
  return { targetDb, chunks, gain };
}

function minFilter(a, r) {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) {
    let m = Infinity;
    for (let k = Math.max(0, i - r); k <= Math.min(a.length - 1, i + r); k++) if (a[k] < m) m = a[k];
    out[i] = m;
  }
  return out;
}

function movingAverage(a, r) {
  const out = new Float32Array(a.length);
  let sum = 0, n = 0;
  for (let i = 0; i < Math.min(a.length, r); i++) { sum += a[i]; n++; }
  for (let i = 0; i < a.length; i++) {
    const add = i + r, drop = i - r - 1;
    if (add < a.length) { sum += a[add]; n++; }
    if (drop >= 0) { sum -= a[drop]; n--; }
    out[i] = sum / n;
  }
  return out;
}

// Gain at time t (seconds), between frames.
export function gainAt(gain, hop, t) {
  if (!gain) return 1;
  const x = t / hop - 0.5;
  const i = Math.floor(x);
  if (i < 0) return gain[0];
  if (i >= gain.length - 1) return gain[gain.length - 1];
  const f = x - i;
  return gain[i] + (gain[i + 1] - gain[i]) * f;
}
