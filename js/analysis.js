// Everything read from the audio itself: the loudness envelope, the noise
// floor, silences, word end times, and sounds the transcript has no word for.
//
// Pure: no DOM, no Web Audio. Works on plain Float32Arrays so it can run in
// a page, a worker, or Node for testing.

export const HOP = 0.01;          // seconds per envelope frame
export const FLOOR_DB = -100;     // what digital silence reads as

// Per HOP-second frame: loudness in dBFS (RMS over all channels), the peak
// for drawing, and two cheap measures of what the sound is like, used to
// tell a held "ummm" from a word (see fillerLikeness): the zero-crossing
// rate, and the spectral tilt, the energy above ~800 Hz relative to below
// it, in dB. Fillers are vowels and hums: few crossings, a dark tilt.
export function computeEnvelope(channels, sampleRate) {
  const b = new EnvelopeBuilder(sampleRate, channels.length, channels[0].length);
  b.push(channels);
  return b.finish();
}

// The same, fed a piece at a time as the audio is read, so a long episode
// never has to be held in memory whole. `push` takes planar Float32Arrays
// of equal length; pieces can be any size.
export class EnvelopeBuilder {
  constructor(sampleRate, numberOfChannels, expectedSamples = 0) {
    this.hop = Math.round(HOP * sampleRate);
    this.nc = numberOfChannels;
    this.a = Math.exp(-2 * Math.PI * 800 / sampleRate);
    const cap = Math.max(16, Math.ceil(expectedSamples / this.hop) + 1);
    this.db = new Float32Array(cap);
    this.peak = new Float32Array(cap);
    this.zcr = new Float32Array(cap);
    this.tilt = new Float32Array(cap);
    this.f = 0;
    this.lp = 0; this.prev = 0;
    this.k = 0; this.sum = 0; this.pk = 0; this.lo = 0; this.hi = 0; this.z = 0;
  }

  push(channels) {
    const nc = this.nc, hop = this.hop, a = this.a, len = channels[0].length;
    let { lp, prev, k, sum, pk, lo, hi, z } = this;
    // Mono and stereo, nearly every file, get a loop without the channel loop.
    const c0 = channels[0], c1 = nc === 2 ? channels[1] : null;
    for (let i = 0; i < len; i++) {
      let mono;
      if (nc === 1) {
        const v = c0[i];
        sum += v * v;
        const av = v < 0 ? -v : v;
        if (av > pk) pk = av;
        mono = v;
      } else if (c1) {
        const v = c0[i], w = c1[i];
        sum += v * v + w * w;
        const av = v < 0 ? -v : v, aw = w < 0 ? -w : w;
        if (av > pk) pk = av;
        if (aw > pk) pk = aw;
        mono = (v + w) / 2;
      } else {
        mono = 0;
        for (let c = 0; c < nc; c++) {
          const v = channels[c][i];
          sum += v * v;
          const av = v < 0 ? -v : v;
          if (av > pk) pk = av;
          mono += v;
        }
        mono /= nc;
      }
      lp = a * lp + (1 - a) * mono;
      const hp = mono - lp;
      lo += lp * lp; hi += hp * hp;
      if ((mono >= 0) !== (prev >= 0)) z++;
      prev = mono;
      if (++k === hop) {
        this.emit(k, sum, pk, lo, hi, z);
        k = 0; sum = 0; pk = 0; lo = 0; hi = 0; z = 0;
      }
    }
    Object.assign(this, { lp, prev, k, sum, pk, lo, hi, z });
  }

  emit(k, sum, pk, lo, hi, z) {
    if (this.f === this.db.length) {
      for (const key of ['db', 'peak', 'zcr', 'tilt']) {
        const bigger = new Float32Array(this.db.length * 2);
        bigger.set(this[key]);
        this[key] = bigger;
      }
    }
    const f = this.f++;
    const ms = sum / (k * this.nc);
    this.db[f] = ms > 1e-10 ? 10 * Math.log10(ms) : FLOOR_DB;
    this.peak[f] = pk;
    this.zcr[f] = z / k;
    this.tilt[f] = 10 * Math.log10((hi + 1e-12) / (lo + 1e-12));
  }

  finish() {
    if (this.k) this.emit(this.k, this.sum, this.pk, this.lo, this.hi, this.z);
    this.k = 0;
    const n = this.f;
    const cut = (x) => (x.length === n ? x : x.slice(0, n));
    return { db: cut(this.db), peak: cut(this.peak), zcr: cut(this.zcr), tilt: cut(this.tilt), hop: HOP, frames: n };
  }
}

// How much a stretch sounds like a filler ("um", "uh", "ahh") rather than
// words: roughly -2 (clearly words) to +2 (clearly a held vowel or hum).
// From three things measured on real speech: fillers are darker (less
// energy above 800 Hz), cross zero less, and change tone more slowly.
export function fillerLikeness(env, start, end) {
  const a = Math.round(start / env.hop) + 2, b = Math.round(end / env.hop) - 2;
  if (b - a < 4 || !env.tilt) return 0;
  let tSum = 0, zSum = 0, dSum = 0;
  for (let f = a; f < b; f++) {
    tSum += env.tilt[f]; zSum += env.zcr[f];
    if (f > a) dSum += Math.abs(env.tilt[f] - env.tilt[f - 1]);
  }
  const n = b - a;
  const tilt = tSum / n, zcr = zSum / n, change = dSum / (n - 1);
  const score = (-4.5 - tilt) / 2.5 + (0.045 - zcr) / 0.015 + (1.55 - change) / 0.45;
  return Math.max(-3, Math.min(3, score / 3 * 2));
}

function percentile(sorted, p) {
  if (!sorted.length) return FLOOR_DB;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

// The room's background level and the talking level, from the spread of
// frame loudness. A suggested silence threshold sits a third of the way from
// the floor up to speech, and at least 6 dB over the floor, so steady hum or
// hiss counts as silence but a quiet word does not.
export function estimateLevels(env) {
  const vals = [];
  for (const v of env.db) if (v > FLOOR_DB + 1) vals.push(v);
  vals.sort((a, b) => a - b);
  const floor = percentile(vals, 0.08);
  const speech = percentile(vals, 0.85);
  const suggested = Math.round(floor + Math.max(6, (speech - floor) / 3));
  return { floor, speech, suggested };
}

// A bool per frame: is it below the threshold? Brief blips over it (a click,
// a breath's edge) shorter than `bridge` seconds inside a quiet stretch are
// treated as quiet too, and so are dips shorter than `bridge` inside sound.
function quietMask(env, thresholdDb, bridge) {
  const n = env.frames;
  const q = new Uint8Array(n);
  for (let i = 0; i < n; i++) q[i] = env.db[i] < thresholdDb ? 1 : 0;
  const maxRun = Math.round(bridge / env.hop);
  // Fill short runs of either kind that sit between longer runs of the other.
  for (const kind of [0, 1]) {
    let i = 0;
    while (i < n) {
      if (q[i] !== kind) { i++; continue; }
      let j = i;
      while (j < n && q[j] === kind) j++;
      if (i > 0 && j < n && j - i <= maxRun) q.fill(1 - kind, i, j);
      i = j;
    }
  }
  return q;
}

function runs(mask, value) {
  const out = [];
  let i = 0;
  const n = mask.length;
  while (i < n) {
    if (mask[i] !== value) { i++; continue; }
    let j = i;
    while (j < n && mask[j] === value) j++;
    out.push([i, j]);
    i = j;
  }
  return out;
}

// Quiet stretches at least minSeconds long. Times in seconds.
export function findSilences(env, { thresholdDb, minSeconds, bridge = 0.08 }) {
  const q = quietMask(env, thresholdDb, bridge);
  const out = [];
  for (const [a, b] of runs(q, 1)) {
    const s = a * env.hop, e = b * env.hop;
    if (e - s >= minSeconds) out.push({ start: s, end: e });
  }
  return out;
}

// Rough longest time a word can take to say, from its letters. Generous on
// purpose: it only stops a word's end running on into a following "um".
function maxWordSeconds(text) {
  const letters = text.replace(/[^\p{L}\p{N}]/gu, '').length;
  return 0.25 + letters * 0.09;
}

// Fill in each word's end: where its sound stops, but never past the next
// word's start (or the longest it could plausibly take). Word-timed captions
// only give starts, and a start-to-next-start span would swallow any pause
// after the word.
export function fillWordEnds(words, env, thresholdDb, duration) {
  const q = quietMask(env, thresholdDb, 0.05);
  const hop = env.hop;
  const holdFrames = Math.round(0.12 / hop);
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    const next = k + 1 < words.length ? words[k + 1].start : duration;
    const limit = Math.min(next, w.start + maxWordSeconds(w.text), duration);
    if (w.timed === false) { w.end = Math.min(w.end ?? limit, next); continue; }
    let f = Math.max(0, Math.round((w.start + 0.06) / hop));
    const fLimit = Math.min(env.frames, Math.round(limit / hop));
    let end = limit;
    for (; f < fLimit; f++) {
      if (!q[f]) continue;
      let g = f;
      while (g < env.frames && q[g] && g - f < holdFrames) g++;
      if (g - f >= holdFrames || g >= fLimit) { end = f * hop; break; }
      f = g;
    }
    w.end = Math.max(w.start + 0.05, Math.min(end, next));
  }
}

// Phrase-timed captions (YouTube Studio's download) only time each cue, so
// the words inside a cue have to be placed by ear. This is a small forced
// alignment: the cue's audio is split into bursts of sound, and the cue's
// words are matched to the bursts in order, so that each burst's length
// fits how long its words take to say. A burst can also belong to no word,
// which is what an "um" the captions left out looks like; it then shows up
// as a sound between words. Within a burst that holds several words they
// share its sound by length.
export const ALIGN = {
  secPerLetter: 0.065, secPerWord: 0.06,
  fitWeight: 1.0,       // cost of a burst's length not fitting its words
  mergePenalty: 1.0,    // per extra burst spanned by one group of words
  skipCost: 1.4,        // leaving a speech-loud burst without words
  skipQuietCost: 0.15,  // leaving a quiet burst (a breath) without words
  fillerWeight: 0.6,    // how much sounding like a filler moves those costs
  maxRuns: 4, maxWords: 12,
};

function expectedSeconds(text) {
  const letters = text.replace(/[^\p{L}\p{N}]/gu, '').length;
  return ALIGN.secPerWord + letters * ALIGN.secPerLetter;
}

export function snapWordsToAudio(words, env, thresholdDb, speechDb = null) {
  const q = quietMask(env, thresholdDb, 0.05);
  const hop = env.hop;
  const quietPeak = speechDb == null ? -Infinity : speechDb - 14;
  let k = 0;
  while (k < words.length) {
    if (words[k].timed !== false) { k++; continue; }
    const cue = words[k].cue;
    let j = k;
    while (j < words.length && words[j].timed === false && words[j].cue === cue) j++;
    alignCue(words.slice(k, j), env, q, hop, quietPeak);
    k = j;
  }
}

function alignCue(group, env, q, hop, quietPeak) {
  const cs = group[0].start, ce = group[group.length - 1].end;
  const fa = Math.max(0, Math.floor(cs / hop)), fb = Math.min(env.frames, Math.ceil(ce / hop));
  const runsF = [];
  for (let f = fa; f < fb; f++) {
    if (q[f]) continue;
    let g = f;
    while (g < fb && !q[g]) g++;
    let pk = FLOOR_DB;
    for (let i = f; i < g; i++) if (env.db[i] > pk) pk = env.db[i];
    runsF.push({ a: f, b: g, s: f * hop, e: g * hop, quiet: pk < quietPeak, um: fillerLikeness(env, f * hop, g * hop) });
    f = g;
  }
  if (!runsF.length) return; // nothing audible: keep the even split

  const n = group.length, m = runsF.length;
  const exp = group.map((w) => expectedSeconds(w.text));
  const expSum = [0];
  for (const e of exp) expSum.push(expSum[expSum.length - 1] + e);
  const INF = 1e18;
  // best[r][w]: lowest cost having used r bursts and placed w words
  const best = Array.from({ length: m + 1 }, () => new Float64Array(n + 1).fill(INF));
  const from = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(null));
  best[0][0] = 0;
  for (let r = 0; r <= m; r++) {
    for (let w = 0; w <= n; w++) {
      const c0 = best[r][w];
      if (c0 >= INF) continue;
      if (r < m) {
        const run = runsF[r];
        const len = run.e - run.s;
        const skip = run.quiet ? ALIGN.skipQuietCost
          : Math.max(0.1, ALIGN.skipCost - ALIGN.fillerWeight * run.um + Math.max(0, len - 1.0) * 4);
        if (c0 + skip < best[r + 1][w]) { best[r + 1][w] = c0 + skip; from[r + 1][w] = { r, w, words: 0 }; }
      }
      if (w === n) continue;
      for (let a = 1; a <= ALIGN.maxRuns && r + a <= m; a++) {
        const span = runsF[r + a - 1].e - runsF[r].s;
        for (let b = 1; b <= ALIGN.maxWords && w + b <= n; b++) {
          const e = expSum[w + b] - expSum[w];
          const fit = Math.log(span / e);
          // Putting words on a single filler-like burst costs extra.
          const umCost = a === 1 ? Math.max(0, runsF[r].um) * ALIGN.fillerWeight : 0;
          const cost = c0 + ALIGN.fitWeight * fit * fit + ALIGN.mergePenalty * (a - 1) + umCost;
          if (cost < best[r + a][w + b]) { best[r + a][w + b] = cost; from[r + a][w + b] = { r, w, words: b }; }
        }
      }
    }
  }
  if (best[m][n] >= INF) return;

  // Walk back, then spread each group's words over its bursts' sound.
  let r = m, w = n;
  while (r > 0 || w > 0) {
    const st = from[r][w];
    if (!st) break;
    if (st.words) {
      const words = group.slice(st.w, w);
      const voiced = [];
      for (let i = st.r; i < r; i++) for (let f = runsF[i].a; f < runsF[i].b; f++) voiced.push(f);
      const weights = words.map((x) => expectedSeconds(x.text));
      const total = weights.reduce((x, y) => x + y, 0);
      let acc = 0;
      const at = (frac) => voiced[Math.min(voiced.length - 1, Math.floor(frac * voiced.length))] * hop;
      words.forEach((x, i) => {
        const a0 = acc / total;
        acc += weights[i];
        const b0 = acc / total;
        x.start = at(a0);
        x.end = Math.max(x.start + hop, at(Math.max(a0, b0 - 1e-9)) + hop);
      });
    }
    r = st.r; w = st.w;
  }
}

// Sound in the gaps between words, where the transcript has nothing: often
// an "um" or "uh" the captioner left out, sometimes a laugh, a breath or a
// cough. Each is min..max seconds long.
// A sound ending within clearOfNext of the next word is skipped: that is
// almost always the word itself starting a little before its timestamp.
export function findUntranscribed(words, env, { thresholdDb, minSeconds = 0.18, maxSeconds = 2.5, clearOfNext = 0.06, duration }) {
  const q = quietMask(env, thresholdDb, 0.06);
  const hop = env.hop;
  const out = [];
  const gapAt = (a, b) => {
    if (b - a < minSeconds + 0.05) return;
    const fa = Math.ceil((a + 0.03) / hop), fb = Math.floor((b - 0.03) / hop);
    let i = fa;
    while (i < fb) {
      if (q[i]) { i++; continue; }
      let j = i;
      while (j < fb && !q[j]) j++;
      const s = i * hop, e = j * hop;
      if (e - s >= minSeconds && e - s <= maxSeconds && b - e > clearOfNext) {
        let pk = FLOOR_DB;
        for (let f = i; f < j; f++) if (env.db[f] > pk) pk = env.db[f];
        out.push({ start: s, end: e, peakDb: pk });
      }
      i = j;
    }
  };
  if (words.length) gapAt(0, words[0].start);
  for (let k = 0; k < words.length; k++) {
    const next = k + 1 < words.length ? words[k + 1].start : duration;
    gapAt(words[k].end, next);
  }
  return out;
}

// Find every run of words matching a term ("um", "you know"). A term's words
// are compared to each word's norm; `*` at a term word's end matches any
// ending ("umm*" finds umm, ummm).
export function findTerms(words, terms) {
  const compiled = terms
    .map((t) => t.trim().toLowerCase().replace(/[‘’]/g, "'"))
    .filter(Boolean)
    .map((t) => ({ term: t, parts: t.split(/\s+/).map((p) => p.replace(/^[^a-z0-9'*]+|[^a-z0-9'*]+$/g, '')).filter(Boolean) }))
    .filter((t) => t.parts.length);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    for (const t of compiled) {
      if (i + t.parts.length > words.length) continue;
      let ok = true;
      for (let k = 0; k < t.parts.length && ok; k++) {
        const p = t.parts[k], w = words[i + k].norm;
        ok = p.endsWith('*') ? w.startsWith(p.slice(0, -1)) && w.length > 0 : w === p;
      }
      if (ok) out.push({ first: i, last: i + t.parts.length - 1, term: t.term });
    }
  }
  // Longest match wins where terms overlap ("you know" over "know").
  out.sort((a, b) => a.first - b.first || (b.last - b.first) - (a.last - a.first));
  const kept = [];
  let upTo = -1;
  for (const m of out) if (m.first > upTo) { kept.push(m); upTo = m.last; }
  return kept;
}
