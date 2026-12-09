// Reads a captions file into a flat list of words with times.
//
// Three shapes are understood:
//  1. YouTube-style "rolling" WebVTT, where every word has its own inline
//     <00:00:01.234><c> word</c> tag (what Audio to Captions and yt-dlp's
//     auto-captions write). Word times are exact. Same reading rule as Video
//     Trimmer's parser: each cue has two content lines and only the second
//     can carry new words.
//  2. Ordinary WebVTT or SRT, one phrase per cue (what YouTube Studio's
//     download button gives). Only the cue has a time, so its words share
//     the cue's span out by length; they are marked `timed: false` and get
//     snapped to the audio later (analysis.js snapWordsToAudio).
//  3. Either of the above with hours left out (MM:SS.mmm) or SRT commas.
//
// Pure: no DOM.

const TIME = String.raw`(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}`;
const CUE_LINE = new RegExp(String.raw`^\s*(${TIME})\s*-->\s*(${TIME})`);
const INLINE_TAG = /<((?:\d+:)?\d{1,2}:\d{2}\.\d{1,3})>/;

export function parseTime(t) {
  const parts = t.replace(',', '.').split(':');
  let s = 0;
  for (const p of parts) s = s * 60 + parseFloat(p);
  return s;
}

// Lowercase, no punctuation at either end, curly apostrophes made straight:
// what search terms are compared against.
export function normWord(text) {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, '')
    .replace(/^'+|'+$/g, '');
}

function makeWord(text, start, timed, cue = null) {
  return { text, start, end: null, timed, cue, norm: normWord(text) };
}

export function parseCaptions(raw) {
  const text = raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const rolling = /<(?:\d+:)?\d{1,2}:\d{2}\.\d{1,3}><c>/.test(text);
  const words = rolling ? parseRolling(text) : parsePhrases(text);
  words.sort((a, b) => a.start - b.start);
  if (!words.length) throw new Error('No words found in that captions file.');
  return { words, format: rolling ? 'word-timed' : 'phrase-timed' };
}

function parseRolling(text) {
  const words = [];
  let cueStart = null;
  let contentLine = -1;
  for (const line of text.split('\n')) {
    const cue = line.match(CUE_LINE);
    if (cue) { cueStart = parseTime(cue[1]); contentLine = 0; continue; }
    if (contentLine === -1) continue;
    if (!line.trim()) {
      // A blank line ends the cue block. Recap cues have a lone " " as their
      // second line, which is not blank to this test but has no words.
      if (line === '') contentLine = -1;
      else contentLine++;
      continue;
    }
    const isNewWords = contentLine === 1;
    contentLine++;
    if (!isNewWords) continue;

    if (!INLINE_TAG.test(line)) {
      // A one-word chunk has nothing to tag: the line is that word.
      for (const w of line.trim().split(/\s+/)) words.push(makeWord(w, cueStart, true));
      continue;
    }
    const lead = line.match(/^([^<]*)</);
    if (lead && lead[1].trim()) {
      for (const w of lead[1].trim().split(/\s+/)) words.push(makeWord(w, cueStart, true));
    }
    const re = /<((?:\d+:)?\d{1,2}:\d{2}\.\d{1,3})><c>([^<]*)<\/c>/g;
    let m;
    while ((m = re.exec(line))) {
      const t = parseTime(m[1]);
      for (const w of m[2].trim().split(/\s+/)) if (w) words.push(makeWord(w, t, true));
    }
  }
  return words;
}

function parsePhrases(text) {
  const words = [];
  const blocks = text.split(/\n\s*\n/);
  let prevText = '';
  let cueNo = 0;
  for (const block of blocks) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => CUE_LINE.test(l));
    if (i === -1) continue;
    const [, a, b] = lines[i].match(CUE_LINE);
    const start = parseTime(a), end = parseTime(b);
    let body = lines.slice(i + 1).join(' ')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/\[[^\]]*\]/g, ' ') // [Music], [Laughter]
      .replace(/\s+/g, ' ').trim();
    if (!body) continue;
    // Some exports repeat the previous cue's words at the start of the next.
    if (prevText && body.startsWith(prevText + ' ')) body = body.slice(prevText.length + 1);
    else if (body === prevText) continue;
    prevText = body;
    cueNo++;

    const parts = body.split(' ');
    const weights = parts.map((p) => p.length + 1);
    const total = weights.reduce((x, y) => x + y, 0);
    let t = start;
    parts.forEach((p, k) => {
      const w = makeWord(p, t, false, cueNo);
      t += (end - start) * weights[k] / total;
      w.end = t;
      words.push(w);
    });
  }
  return words;
}
