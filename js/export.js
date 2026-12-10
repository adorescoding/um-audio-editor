// Writing results out: the edited audio as WAV, Audacity label files, and
// the transcript re-timed to the edit.
//
// Pure apart from producing Blobs.

import { gainAt } from './level.js';

// Equal-power crossfade at every join, so a cut never clicks.
export const DEFAULT_XFADE = 0.012;

const PIECE_SECONDS = 10;   // audio read and written at a time

// Render the kept segments of `source` (see source.js) to 16-bit PCM WAV,
// reading and writing it a piece at a time so a long episode never needs to
// be in memory whole. Each piece goes to `write(arrayBuffer)` if given (a
// file on disk); otherwise the pieces are gathered into the returned Blob.
// `onProgress(fraction)` is awaited between pieces so the page stays live.
export async function renderWav(source, segments, { gain = null, hop = 0.01, xfade = DEFAULT_XFADE, onProgress, write } = {}) {
  const sr = source.sampleRate, nc = source.numberOfChannels, len = source.length;
  const segs = segments
    .map((g) => ({ a: Math.round(g.start * sr), b: Math.min(len, Math.round(g.end * sr)) }))
    .filter((g) => g.b > g.a);
  const total = segs.reduce((s, g) => s + g.b - g.a, 0);

  const parts = [];
  const put = write || (async (buf) => { parts.push(buf); });
  await put(wavHeader(total, nc, sr));

  // Samples held back from the previous segment's tail, already faded out,
  // to be summed into the next segment's faded-in head.
  let carry = null;
  let done = 0;
  const step = PIECE_SECONDS * sr;

  for (let k = 0; k < segs.length; k++) {
    const { a, b } = segs[k];
    const xf = Math.min(Math.round(xfade * sr), Math.floor((b - a) / 2));
    const isLast = k === segs.length - 1;
    const headN = carry ? Math.min(xf, carry[0].length) : 0;
    // The fade-out runs past the segment's end, into the cut, so the output
    // is exactly as long as the kept segments add up to and times computed
    // by Edits.toEdited stay true however many cuts there are.
    const tailN = isLast ? 0 : Math.min(xf, len - b);

    for (let p = a; p < b; p += step) {
      const q = Math.min(b, p + step), n = q - p;
      const data = await source.read(p, q);
      const out = new Int16Array(n * nc);
      for (let i = 0; i < n; i++) {
        const s = p + i, h = s - a;
        const g = gain ? gainAt(gain, hop, s / sr) : 1;
        const w = h < headN ? Math.sin((h + 0.5) / headN * Math.PI / 2) : 1;
        for (let c = 0; c < nc; c++) {
          let v = data[c][i] * g;
          if (h < headN) v = v * w + carry[c][h];
          if (v > 1) v = 1; else if (v < -1) v = -1;
          out[i * nc + c] = v < 0 ? v * 0x8000 : v * 0x7fff;
        }
      }
      await put(out.buffer);
      done += n;
      if (onProgress) await onProgress(done / total);
    }

    const tail = tailN ? await source.read(b, b + tailN) : null;
    carry = Array.from({ length: nc }, () => new Float32Array(tailN));
    for (let i = 0; i < tailN; i++) {
      const s = b + i;
      const g = gain ? gainAt(gain, hop, s / sr) : 1;
      const w = Math.cos((i + 0.5) / tailN * Math.PI / 2);
      for (let c = 0; c < nc; c++) carry[c][i] = tail[c][i] * g * w;
    }
  }
  if (onProgress) await onProgress(1);
  return write ? null : new Blob(parts, { type: 'audio/wav' });
}

function wavHeader(frames, nc, sr) {
  const dataBytes = frames * nc * 2;
  const header = new DataView(new ArrayBuffer(44));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) header.setUint8(o + i, s.charCodeAt(i)); };
  // Over 4 GB the sizes can't be written; players read to the end then.
  const cap = (n) => Math.min(n, 0xffffffff);
  str(0, 'RIFF'); header.setUint32(4, cap(36 + dataBytes), true); str(8, 'WAVE');
  str(12, 'fmt '); header.setUint32(16, 16, true); header.setUint16(20, 1, true);
  header.setUint16(22, nc, true); header.setUint32(24, sr, true);
  header.setUint32(28, sr * nc * 2, true); header.setUint16(32, nc * 2, true);
  header.setUint16(34, 16, true); str(36, 'data'); header.setUint32(40, cap(dataBytes), true);
  return header.buffer;
}

// Audacity label track: "start<TAB>end<TAB>label" per line, seconds.
export function audacityLabels(regions) {
  return regions
    .map((r) => `${r.start.toFixed(6)}\t${r.end.toFixed(6)}\t${(r.label || '').replace(/[\t\n]/g, ' ')}`)
    .join('\n') + '\n';
}

function vttTime(t) {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}.${p(ms % 1000, 3)}`;
}

// The words that survive the edit, re-timed, as ordinary WebVTT: a cue per
// short phrase, broken at sentence ends, long gaps and every ~8 words.
export function editedVtt(words, edits) {
  const kept = [];
  for (const w of words) {
    const mid = (w.start + (w.end ?? w.start + 0.2)) / 2;
    if (edits.cutAt(mid)) continue;
    kept.push({ text: w.text, start: edits.toEdited(w.start), end: edits.toEdited(w.end ?? w.start + 0.2) });
  }
  const cues = [];
  let cur = [];
  const close = () => { if (cur.length) cues.push(cur); cur = []; };
  for (let i = 0; i < kept.length; i++) {
    const w = kept[i];
    if (cur.length && (w.start - cur[cur.length - 1].end > 1.0 || cur.length >= 8)) close();
    cur.push(w);
    if (/[.!?]["')\]]*$/.test(w.text)) close();
  }
  close();
  let out = 'WEBVTT\n\n';
  cues.forEach((c, i) => {
    const end = Math.max(c[c.length - 1].end, c[0].start + 0.3);
    out += `${i + 1}\n${vttTime(c[0].start)} --> ${vttTime(end)}\n${c.map((w) => w.text).join(' ')}\n\n`;
  });
  return out;
}
