// Writing results out: the edited audio as WAV, Audacity label files, and
// the transcript re-timed to the edit.
//
// Pure apart from producing Blobs.

import { gainAt } from './level.js';

// Equal-power crossfade at every join, so a cut never clicks.
export const DEFAULT_XFADE = 0.012;

// Render kept segments of `channels` (Float32Arrays) to 16-bit PCM WAV.
// Built in pieces so a long episode never needs one huge buffer.
// `onProgress(fraction)` is awaited between pieces so the page stays live.
export async function renderWav(channels, sampleRate, segments, { gain = null, hop = 0.01, xfade = DEFAULT_XFADE, onProgress } = {}) {
  const nc = channels.length;
  const total = segments.reduce((s, g) => s + Math.round((g.end - g.start) * sampleRate), 0);
  const parts = [];
  const PIECE = 1 << 16; // frames per written piece

  // Samples held back from the previous segment's tail, already faded out,
  // to be summed into the next segment's faded-in head.
  let carry = null;
  let written = 0;
  let sinceYield = 0;

  const out = new Int16Array(PIECE * nc);
  let outPos = 0;
  const flush = () => {
    if (!outPos) return;
    parts.push(out.slice(0, outPos * nc).buffer);
    written += outPos;
    outPos = 0;
  };
  const push = (frameVals) => {
    for (let c = 0; c < nc; c++) {
      let v = frameVals[c];
      if (v > 1) v = 1; else if (v < -1) v = -1;
      out[outPos * nc + c] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    outPos++;
    if (outPos === PIECE) flush();
  };

  const frame = new Float32Array(nc);
  for (let k = 0; k < segments.length; k++) {
    const seg = segments[k];
    const a = Math.round(seg.start * sampleRate);
    const b = Math.min(channels[0].length, Math.round(seg.end * sampleRate));
    const len = b - a;
    if (len <= 0) continue;
    const xf = Math.min(Math.round(xfade * sampleRate), Math.floor(len / 2));
    const isFirst = carry === null, isLast = k === segments.length - 1;
    const headN = isFirst ? 0 : Math.min(xf, carry.length / nc);
    // The fade-out runs past the segment's end, into the cut, so the output
    // is exactly as long as the kept segments add up to and times computed
    // by Edits.toEdited stay true however many cuts there are.
    const tailN = isLast ? 0 : Math.min(xf, channels[0].length - b);

    for (let i = 0; i < len; i++) {
      const s = a + i;
      const g = gain ? gainAt(gain, hop, s / sampleRate) : 1;
      for (let c = 0; c < nc; c++) frame[c] = channels[c][s] * g;
      if (i < headN) {
        const w = Math.sin((i + 0.5) / headN * Math.PI / 2);
        for (let c = 0; c < nc; c++) frame[c] = frame[c] * w + carry[i * nc + c];
      }
      push(frame);
      if (++sinceYield >= 1 << 20) {
        sinceYield = 0;
        if (onProgress) await onProgress((written + outPos) / total);
      }
    }
    carry = new Float32Array(tailN * nc);
    for (let i = 0; i < tailN; i++) {
      const s = b + i;
      const g = gain ? gainAt(gain, hop, s / sampleRate) : 1;
      const w = Math.cos((i + 0.5) / tailN * Math.PI / 2);
      for (let c = 0; c < nc; c++) carry[i * nc + c] = channels[c][s] * g * w;
    }
  }
  flush();

  const dataBytes = written * nc * 2;
  const header = new DataView(new ArrayBuffer(44));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) header.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); header.setUint32(4, 36 + dataBytes, true); str(8, 'WAVE');
  str(12, 'fmt '); header.setUint32(16, 16, true); header.setUint16(20, 1, true);
  header.setUint16(22, nc, true); header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * nc * 2, true); header.setUint16(32, nc * 2, true);
  header.setUint16(34, 16, true); str(36, 'data'); header.setUint32(40, dataBytes, true);
  if (onProgress) await onProgress(1);
  return new Blob([header.buffer, ...parts], { type: 'audio/wav' });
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
