// Checks for the parts with no UI: captions parsing, analysis, the cut list,
// levelling and WAV export. Synthetic audio, so it runs anywhere: npm test.
import assert from 'assert/strict';
import { parseCaptions, normWord } from '../js/vtt.js';
import { MemorySource } from '../js/source.js';
import { computeEnvelope, EnvelopeBuilder, estimateLevels, findSilences, fillWordEnds, findUntranscribed, findTerms, snapWordsToAudio, fillerLikeness } from '../js/analysis.js';
import { Edits } from '../js/edits.js';
import { planLevel } from '../js/level.js';
import { renderWav, editedVtt, audacityLabels } from '../js/export.js';

let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log('  ok  ', name); }
  catch (e) { failed++; console.log('  FAIL', name, '\n       ', e.message); }
}

const SR = 16000;
// Noise at -70 dB with tone bursts ("speech") where asked.
// Bursts are a 180 Hz tone (which sounds like a held "ummm" to
// fillerLikeness) unless kind is 'noise' (bright and busy, like words).
function synth(seconds, bursts, kind = 'tone') {
  const a = new Float32Array(Math.round(seconds * SR));
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let i = 0; i < a.length; i++) a[i] = rnd() * 0.0003 * 1.7;
  for (const [s, e, amp = 0.2] of bursts) {
    for (let i = Math.round(s * SR); i < Math.round(e * SR); i++) {
      a[i] += kind === 'noise' ? amp * rnd() : amp * Math.sin(i * 2 * Math.PI * 180 / SR);
    }
  }
  return a;
}

const ROLLING = `WEBVTT
Kind: captions
Language: en

00:00:00.500 --> 00:00:02.000 align:start position:0%
 
Hello<00:00:01.000><c> there,</c><00:00:01.500><c> um</c>

00:00:02.000 --> 00:00:02.010 align:start position:0%
Hello there, um
 

00:00:02.010 --> 00:00:04.000 align:start position:0%
Hello there, um
you<00:00:03.000><c> know</c>

00:00:04.000 --> 00:00:04.010 align:start position:0%
you know
 

00:00:04.010 --> 00:00:05.000 align:start position:0%
you know
end.
`;

const SRT = `1
00:00:00,500 --> 00:00:02,000
Hello there friend

2
00:00:03,000 --> 00:00:04,000
[Music] this is fine
`;

await t('rolling VTT: every word once, with its time', () => {
  const { words, format } = parseCaptions(ROLLING);
  assert.equal(format, 'word-timed');
  assert.deepEqual(words.map((w) => w.text), ['Hello', 'there,', 'um', 'you', 'know', 'end.']);
  assert.deepEqual(words.map((w) => w.start), [0.5, 1, 1.5, 2.01, 3, 4.01]);
});

await t('SRT: phrases split into words, [Music] dropped', () => {
  const { words, format } = parseCaptions(SRT);
  assert.equal(format, 'phrase-timed');
  assert.deepEqual(words.map((w) => w.text), ['Hello', 'there', 'friend', 'this', 'is', 'fine']);
  assert.equal(words[0].start, 0.5);
  assert.ok(Math.abs(words[2].end - 2) < 1e-9);
  assert.equal(words[3].start, 3);
});

await t('normWord strips punctuation and case', () => {
  assert.equal(normWord('"Like,'), 'like');
  assert.equal(normWord('Don\u2019t.'), "don't");
});

await t('findTerms: phrases, wildcards, longest match wins', () => {
  const words = ['so', 'you', 'know', 'ummm', 'I', 'know', 'Uh,'].map((x) => ({ text: x, norm: normWord(x) }));
  const m = findTerms(words, ['you know', 'know', 'umm*', 'uh']);
  assert.deepEqual(m.map((x) => [x.first, x.last, x.term]), [[1, 2, 'you know'], [3, 3, 'umm*'], [5, 5, 'know'], [6, 6, 'uh']]);
});

await t('levels and silences from synthetic audio', () => {
  const a = synth(10, [[1, 3], [5.5, 7]]);
  const env = computeEnvelope([a], SR);
  const lv = estimateLevels(env);
  assert.ok(lv.floor < -60 && lv.floor > -80, `floor ${lv.floor}`);
  assert.ok(lv.speech > -25, `speech ${lv.speech}`);
  const sil = findSilences(env, { thresholdDb: lv.suggested, minSeconds: 1 });
  assert.equal(sil.length, 3);
  assert.ok(Math.abs(sil[1].start - 3) < 0.03 && Math.abs(sil[1].end - 5.5) < 0.03, JSON.stringify(sil[1]));
});

await t('word ends stop where the sound does; a gap sound is found', () => {
  // word at 1.0-1.4, an "um" at 2.0-2.4 with no word, next word at 3.0
  const a = synth(5, [[1, 1.4], [2, 2.4], [3, 3.5]]);
  const env = computeEnvelope([a], SR);
  const lv = estimateLevels(env);
  const words = [{ text: 'hello', start: 1, end: null }, { text: 'world', start: 3, end: null }];
  fillWordEnds(words, env, lv.suggested, 5);
  assert.ok(Math.abs(words[0].end - 1.4) < 0.05, `end ${words[0].end}`);
  const u = findUntranscribed(words, env, { thresholdDb: lv.suggested, duration: 5 });
  assert.equal(u.length, 1);
  assert.ok(Math.abs(u[0].start - 2) < 0.04 && Math.abs(u[0].end - 2.4) < 0.04, JSON.stringify(u[0]));
});

await t('phrase-timed words move onto the sound inside their cue', () => {
  const a = synth(4, [[0.5, 0.9], [2.5, 3.0]], 'noise');
  const env = computeEnvelope([a], SR);
  const lv = estimateLevels(env);
  // Word lengths that fit the bursts. (Pure tones sound like a held "ummm"
  // to fillerLikeness, so a badly fitting word would rather skip a burst.)
  const words = [{ text: 'hello', start: 0, end: 2, timed: false, cue: 1 }, { text: 'world', start: 2, end: 4, timed: false, cue: 1 }];
  snapWordsToAudio(words, env, lv.suggested);
  assert.ok(Math.abs(words[0].start - 0.5) < 0.03, `a ${words[0].start}`);
  assert.ok(Math.abs(words[1].start - 2.5) < 0.05, `b ${words[1].start}`);
});

await t('Edits: merge, subtract, kept, time mapping, undo', () => {
  const e = new Edits(10);
  e.add(1, 2); e.add(1.5, 3); e.add(5, 6);
  assert.deepEqual(e.snapshot(), [{ start: 1, end: 3 }, { start: 5, end: 6 }]);
  e.subtract(2, 2.5);
  assert.deepEqual(e.snapshot(), [{ start: 1, end: 2 }, { start: 2.5, end: 3 }, { start: 5, end: 6 }]);
  assert.deepEqual(e.kept(), [{ start: 0, end: 1 }, { start: 2, end: 2.5 }, { start: 3, end: 5 }, { start: 6, end: 10 }]);
  assert.ok(Math.abs(e.toEdited(7) - 4.5) < 1e-9);
  assert.ok(Math.abs(e.editedDuration() - 7.5) < 1e-9);
  e.undo();
  assert.deepEqual(e.snapshot(), [{ start: 1, end: 3 }, { start: 5, end: 6 }]);
  e.redo();
  assert.equal(e.cuts.length, 3);
});

await t('fillerLikeness: a held tone scores as filler, noise as words', () => {
  const tone = computeEnvelope([synth(2, [[0.5, 1.5]])], SR);
  const noise = computeEnvelope([synth(2, [[0.5, 1.5]], 'noise')], SR);
  assert.ok(fillerLikeness(tone, 0.5, 1.5) > 1, `tone ${fillerLikeness(tone, 0.5, 1.5)}`);
  assert.ok(fillerLikeness(noise, 0.5, 1.5) < -1, `noise ${fillerLikeness(noise, 0.5, 1.5)}`);
});

await t('levelling brings a quiet half up to the loud half', () => {
  const a = synth(40, [[0, 20, 0.2], [20, 40, 0.05]]);
  const env = computeEnvelope([a], SR);
  const plan = planLevel(env, { chunkSeconds: 5, maxBoostDb: 12, maxCutDb: 12, strength: 1, gateDb: -60 });
  const g = (t) => 20 * Math.log10(plan.gain[Math.round(t / env.hop)]);
  // 12 dB apart -> about -6 / +6 around the target
  assert.ok(g(5) < -4 && g(5) > -8, `loud gain ${g(5)}`);
  assert.ok(g(35) > 4 && g(35) < 8, `quiet gain ${g(35)}`);
});

await t('WAV export is exactly as long as the kept audio', async () => {
  const a = synth(3, [[0, 3, 0.3]]);
  const e = new Edits(3);
  e.add(1, 1.5); e.add(2, 2.25);
  const blob = await renderWav(new MemorySource([a, a], SR), e.kept());
  const buf = new DataView(await blob.arrayBuffer());
  assert.equal(String.fromCharCode(buf.getUint8(0), buf.getUint8(1), buf.getUint8(2), buf.getUint8(3)), 'RIFF');
  const frames = buf.getUint32(40, true) / 4;
  assert.equal(frames, Math.round(2.25 * SR));
  // no clicks: max sample-to-sample jump stays near the sine's own slope
  let maxJump = 0, prev = buf.getInt16(44, true);
  for (let i = 1; i < frames; i++) { const v = buf.getInt16(44 + i * 4, true); maxJump = Math.max(maxJump, Math.abs(v - prev)); prev = v; }
  const sineSlope = 0.3 * 2 * Math.PI * 180 / SR * 32767;
  assert.ok(maxJump < sineSlope * 1.6, `jump ${maxJump} vs slope ${sineSlope.toFixed(0)}`);
});

await t('measuring piece by piece matches measuring all at once', () => {
  const a = synth(2.3456, [[0.3, 1.1], [1.5, 2.2, 0.1]]);
  const b = a.map((v, i) => v * 0.5 + Math.sin(i / 7) * 0.01);
  const whole = computeEnvelope([a, b], SR);
  const eb = new EnvelopeBuilder(SR, 2);
  for (let p = 0, step = 997; p < a.length; p += step) eb.push([a.subarray(p, p + step), b.subarray(p, p + step)]);
  const parts = eb.finish();
  assert.equal(parts.frames, whole.frames);
  for (const k of ['db', 'peak', 'zcr', 'tilt']) assert.deepEqual(parts[k], whole[k], k);
});

await t('WAV export written in pieces matches the Blob', async () => {
  const a = synth(25, [[0, 25, 0.3]]);
  const e = new Edits(25);
  e.add(3, 4); e.add(12, 19.5);
  const src = new MemorySource([a], SR);
  const whole = new Uint8Array(await (await renderWav(src, e.kept())).arrayBuffer());
  const pieces = [];
  assert.equal(await renderWav(src, e.kept(), { write: async (buf) => { pieces.push(new Uint8Array(buf)); } }), null);
  const joined = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  pieces.reduce((o, p) => (joined.set(p, o), o + p.length), 0);
  assert.deepEqual(joined, whole);
  assert.equal(new DataView(whole.buffer).getUint32(40, true) / 2, Math.round(16.5 * SR));
});

await t('WAV export with hundreds of cuts reads the audio through once', async () => {
  const a = synth(120, [[0, 120, 0.3]]);
  const e = new Edits(120);
  for (let s = 1; s < 119; s += 0.4) e.add(s, s + 0.15);
  const src = new MemorySource([a], SR);
  let reads = 0, samples = 0;
  const counted = { ...src, sampleRate: SR, numberOfChannels: 1, length: a.length,
    read: (x, y) => { reads++; samples += y - x; return src.read(x, y); } };
  const blob = await renderWav(counted, e.kept());
  assert.ok(e.cuts.length > 250, `${e.cuts.length} cuts`);
  assert.ok(reads < 20, `${reads} reads`);
  assert.ok(samples < a.length * 1.3, `read ${(samples / a.length).toFixed(2)}x the audio`);
  assert.equal((blob.size - 44) / 2, e.kept().reduce((n, g) => n + Math.min(a.length, Math.round(g.end * SR)) - Math.round(g.start * SR), 0));
  // And it's the right audio in the right place: away from the crossfades,
  // every kept sample is the original's.
  const out = new Int16Array(await blob.slice(44).arrayBuffer());
  const xf = Math.round(0.012 * SR) + 1;
  let o = 0, bad = 0;
  for (const g of e.kept()) {
    const s0 = Math.round(g.start * SR), s1 = Math.min(a.length, Math.round(g.end * SR));
    for (let i = s0 + xf; i < s1 - xf; i++) {
      const v = Math.max(-1, Math.min(1, a[i]));
      if (Math.abs(out[o + i - s0] - Math.trunc(v < 0 ? v * 0x8000 : v * 0x7fff)) > 1) bad++;
    }
    o += s1 - s0;
  }
  assert.equal(bad, 0, `${bad} samples differ`);
});

await t('edited VTT drops cut words and shifts the rest', () => {
  const { words } = parseCaptions(ROLLING);
  words.forEach((w, i) => { w.end = (words[i + 1]?.start ?? 5) - 0.05; });
  const e = new Edits(5);
  e.add(1.5, 2.0); // the "um"
  const v = editedVtt(words, e);
  assert.ok(!/\bum\b/.test(v), v);
  assert.ok(v.includes(' --> 00:00:04.450'), v); // "end." ended at 4.95, now 0.5 s earlier
});

await t('Audacity labels format', () => {
  assert.equal(audacityLabels([{ start: 1, end: 2.5, label: 'um' }]), '1.000000\t2.500000\tum\n');
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
