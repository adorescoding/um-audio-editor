// The shared state of an open episode and the actions on it. The views
// (waveform, transcript, sidebar) read from `app` and call these; they
// redraw on the 'change' events fired through `app.on`.

import { computeEnvelope, estimateLevels, findSilences, fillWordEnds, snapWordsToAudio, findUntranscribed, findTerms } from './analysis.js';
import { Edits } from './edits.js';
import { planLevel } from './level.js';
import { Player } from './player.js';
import { loadSettings, saveSettings, loadLists, saveLists, loadProject, saveProject,
  SOUND_COLOR, BREATH_COLOR, PAUSE_COLOR } from './settings.js';

export const app = {
  file: null, captionsName: null,
  buffer: null, channels: null, sampleRate: 0, duration: 0,
  env: null, levels: null,
  words: [], wordStarts: [], format: null,
  settings: loadSettings(),
  lists: loadLists(),
  categories: [],   // [{id, name, color, show, kind, items}]
  items: [],        // all found items, by time
  ignored: new Set(),
  edits: null,
  level: null,
  player: new Player(),
  view: { start: 0, end: 30 },
  playhead: 0,
  selection: null,  // {start, end}
  selectedCut: null,
  current: null,    // key of the item being reviewed
  activeCat: null,
  listeners: {},
};

export function on(ev, fn) { (app.listeners[ev] ||= new Set()).add(fn); }
export function emit(ev, data) { for (const fn of app.listeners[ev] || []) fn(data); }

// ── Opening ────────────────────────────────────────────────────────────

export async function openEpisode(audioFile, captionsText, captionsName, onStatus) {
  app.player.stop();
  onStatus?.('Reading the audio file…');
  const bytes = await audioFile.arrayBuffer();
  onStatus?.('Decoding the audio (a long episode can take a little while)…');
  const ctx = app.player.ensureContext();
  let buffer;
  try {
    buffer = await ctx.decodeAudioData(bytes);
  } catch {
    throw new Error("This browser couldn't read that audio file. Try saving it as MP3 or WAV first.");
  }
  app.file = audioFile;
  app.buffer = buffer;
  app.player.buffer = buffer;
  app.channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  app.sampleRate = buffer.sampleRate;
  app.duration = buffer.duration;

  onStatus?.('Measuring loudness…');
  await tick();
  app.env = computeEnvelope(app.channels, app.sampleRate);
  app.levels = estimateLevels(app.env);

  app.words = [];
  app.format = null;
  app.captionsName = captionsName || null;
  if (captionsText) {
    const { parseCaptions } = await import('./vtt.js');
    const parsed = parseCaptions(captionsText);
    app.words = parsed.words.filter((w) => w.start < app.duration);
    app.format = parsed.format;
    app.wordStarts = app.words.map((w) => ({ start: w.start, end: w.end }));
  }

  app.edits = new Edits(app.duration);
  app.ignored = new Set();
  app.selection = null;
  app.selectedCut = null;
  app.current = null;
  app.playhead = 0;
  app.view = { start: 0, end: Math.min(app.duration, 30) };
  app.settings = loadSettings();
  app.settings.thresholdDb = null;

  const saved = loadProject(audioFile);
  let restored = null;
  if (saved) {
    if (typeof saved.thresholdDb === 'number') app.settings.thresholdDb = saved.thresholdDb;
    app.edits.restore(saved.cuts || []);
    app.ignored = new Set(saved.ignored || []);
    restored = saved;
  }
  app.edits.onChange(() => { persist(); emit('edits'); });

  onStatus?.('Finding pauses and filler words…');
  await tick();
  analyze();
  replanLevel();
  return { restored };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

export function threshold() {
  return app.settings.thresholdDb ?? app.levels.suggested;
}

// ── Analysis: what's found where ───────────────────────────────────────

export function analyze() {
  const th = threshold();
  const S = app.settings;
  // Word times are recomputed from the file's own each time, since end
  // times (and phrase-timed starts) depend on the threshold.
  app.words.forEach((w, i) => { w.start = app.wordStarts[i].start; w.end = app.wordStarts[i].end; });
  if (app.format === 'phrase-timed') snapWordsToAudio(app.words, app.env, th, app.levels.speech);
  fillWordEnds(app.words, app.env, th, app.duration);

  const words = app.words;
  const cats = [];
  const pad = S.wordPad;
  const ctxText = (a, b) => {
    const pre = words.slice(Math.max(0, a - 3), a).map((w) => w.text).join(' ');
    const mid = words.slice(a, b + 1).map((w) => w.text).join(' ');
    const post = words.slice(b + 1, b + 4).map((w) => w.text).join(' ');
    return { pre, mid, post };
  };

  // Word lists need a transcript; without one they are left out entirely.
  for (const list of words.length ? app.lists : []) {
    const matches = findTerms(words, list.terms);
    const items = matches.map((m) => {
      const first = words[m.first], last = words[m.last];
      const prevEnd = m.first > 0 ? words[m.first - 1].end : 0;
      const nextStart = m.last + 1 < words.length ? words[m.last + 1].start : app.duration;
      const start = Math.max(prevEnd, first.start - pad);
      const end = Math.min(nextStart, last.end + pad);
      return { key: `${list.id}:${first.start.toFixed(2)}`, cat: list.id, kind: 'word', start, end,
        cutStart: start, cutEnd: end, first: m.first, last: m.last, term: m.term, text: ctxText(m.first, m.last) };
    });
    cats.push({ id: list.id, name: list.name, color: list.color, show: list.show !== false, kind: 'word', items });
  }

  if (words.length) {
    const sounds = findUntranscribed(words, app.env, { thresholdDb: th, duration: app.duration });
    const cut = app.levels.speech - S.fillerWithinDb;
    const near = (t) => {
      let i = words.findIndex((w) => w.start > t);
      if (i === -1) i = words.length;
      return { pre: words.slice(Math.max(0, i - 3), i).map((w) => w.text).join(' '), post: words.slice(i, i + 3).map((w) => w.text).join(' ') };
    };
    const mk = (cat) => (s) => ({ key: `${cat}:${s.start.toFixed(2)}`, cat, kind: 'sound', start: s.start, end: s.end,
      cutStart: Math.max(0, s.start - 0.02), cutEnd: Math.min(app.duration, s.end + 0.02), peakDb: s.peakDb, text: near(s.start) });
    cats.push({ id: 'sounds', name: 'Possible fillers (no word)', color: SOUND_COLOR, show: S.showSounds, kind: 'sound',
      hint: 'Sounds between words that the transcript has nothing for. Usually an "um" or "uh" the captions left out.',
      items: sounds.filter((s) => s.peakDb >= cut).map(mk('sounds')) });
    cats.push({ id: 'breaths', name: 'Breaths & quiet sounds', color: BREATH_COLOR, show: S.showBreaths, kind: 'sound',
      hint: 'Quieter sounds between words: mostly breaths, sometimes a mouth click or a soft "mm".',
      items: sounds.filter((s) => s.peakDb < cut).map(mk('breaths')) });
  }

  const silences = findSilences(app.env, { thresholdDb: th, minSeconds: S.minPause });
  cats.push({ id: 'pauses', name: 'Long pauses', color: PAUSE_COLOR, show: S.showPauses, kind: 'pause',
    hint: `Quiet for ${S.minPause.toFixed(1)} s or more.`,
    items: silences.map((s) => {
      // Leave a hair of room on each side so a removed pause can't clip the
      // start or end of the words around it.
      const edge = Math.min(0.06, (s.end - s.start) / 4);
      return { key: `pauses:${s.start.toFixed(2)}`, cat: 'pauses', kind: 'pause', start: s.start, end: s.end,
        cutStart: s.start + edge, cutEnd: s.end - edge };
    }) });

  app.categories = cats;
  app.items = cats.flatMap((c) => c.items).sort((a, b) => a.start - b.start);
  if (!app.activeCat || !cats.some((c) => c.id === app.activeCat)) app.activeCat = cats.find((c) => c.items.length)?.id ?? null;
  emit('analysis');
}

export function category(id) { return app.categories.find((c) => c.id === id) || null; }
export function itemByKey(key) { return app.items.find((i) => i.key === key) || null; }

// 'open' | 'cut' | 'shortened' | 'skipped'
export function itemStatus(item) {
  const len = item.cutEnd - item.cutStart;
  const cov = len > 0 ? app.edits.covered(item.cutStart, item.cutEnd) / len : 0;
  if (cov >= 0.85) return 'cut';
  if (item.kind === 'pause' && cov > 0.02) return 'shortened';
  if (item.kind !== 'pause' && cov > 0.3) return 'cut';
  if (app.ignored.has(item.key)) return 'skipped';
  return 'open';
}

// ── Edits ──────────────────────────────────────────────────────────────

export function cutItem(item, { record = true, silent = false } = {}) {
  app.ignored.delete(item.key);
  return app.edits.add(item.cutStart, item.cutEnd, { record, silent });
}

export function restoreItem(item, { record = true, silent = false } = {}) {
  const a = item.kind === 'pause' ? item.start : item.cutStart;
  const b = item.kind === 'pause' ? item.end : item.cutEnd;
  app.edits.subtract(a, b, { record, silent });
}

// Shorten a pause to `S.shortenTo` seconds: cut out the middle, so half the
// kept pause sits after the last word and half before the next.
export function shortenPause(item, { record = true, silent = false } = {}) {
  const keep = app.settings.shortenTo;
  const len = item.end - item.start;
  if (len <= keep + 0.02) return null;
  app.ignored.delete(item.key);
  if (record) app.edits.checkpoint();
  app.edits.subtract(item.start, item.end, { record: false, silent: true });
  return app.edits.add(item.start + keep / 2, item.end - keep / 2, { record: false, silent });
}

export function toggleSkip(item) {
  if (app.ignored.has(item.key)) app.ignored.delete(item.key);
  else app.ignored.add(item.key);
  persist();
  emit('edits');
}

// Bulk: one undo step for the lot. Skipped spots are left alone.
export function bulk(catId, action) {
  const cat = category(catId);
  if (!cat) return 0;
  app.edits.checkpoint();
  let n = 0;
  for (const item of cat.items) {
    const st = itemStatus(item);
    if (action === 'restore') { if (st === 'cut' || st === 'shortened') { restoreItem(item, { record: false, silent: true }); n++; } continue; }
    if (st === 'skipped') continue;
    if (action === 'cut' && st !== 'cut') { cutItem(item, { record: false, silent: true }); n++; }
    if (action === 'shorten' && st === 'open') { if (shortenPause(item, { record: false, silent: true })) n++; }
  }
  app.edits.emit();
  return n;
}

export function cutSelection() {
  if (!app.selection) return;
  const { start, end } = app.selection;
  const c = app.edits.add(start, end);
  app.selection = null;
  app.selectedCut = c?.id ?? null;
  emit('selection');
}

// ── Listening ──────────────────────────────────────────────────────────

export function segmentsFor(from, to) {
  return app.settings.hearEdits ? app.edits.kept(from, to) : [{ start: from, end: to }];
}

export function playFrom(t, to = app.duration) {
  app.player.gain = app.settings.level.enabled && app.level ? app.level.gain : null;
  app.player.hop = app.env.hop;
  app.player.play(segmentsFor(Math.max(0, t), to), { onEnd: () => emit('playstate') });
  emit('playstate');
}

export function playAround(item) {
  const S = app.settings;
  playFrom(Math.max(0, item.start - S.before), Math.min(app.duration, item.end + S.after));
}

export function stopPlayback() {
  const pos = app.player.position();
  app.player.stop();
  if (pos != null) app.playhead = pos;
  emit('playstate');
}

export function togglePlay() {
  if (app.player.playing) stopPlayback();
  else playFrom(app.playhead);
}

// ── Review navigation ──────────────────────────────────────────────────

export function goTo(item, { play = false } = {}) {
  if (!item) return;
  app.current = item.key;
  app.activeCat = item.cat;
  app.selectedCut = null;
  app.selection = null;
  const ctx = Math.max(app.settings.before, app.settings.after, 2);
  const span = Math.max(item.end - item.start + 2 * ctx, 6);
  const mid = (item.start + item.end) / 2;
  setView(mid - span / 2, mid + span / 2);
  app.playhead = Math.max(0, item.start - app.settings.before);
  emit('current');
  if (play) playAround(item);
}

export function step(dir) {
  const cat = category(app.activeCat);
  if (!cat || !cat.items.length) return;
  const list = cat.items.filter((i) => itemStatus(i) !== 'skipped' || i.key === app.current);
  if (!list.length) return;
  const cur = itemByKey(app.current);
  let next;
  if (!cur || cur.cat !== cat.id) {
    const t = app.playhead;
    next = dir > 0 ? list.find((i) => i.start >= t) ?? list[0] : [...list].reverse().find((i) => i.start < t) ?? list[list.length - 1];
  } else {
    const idx = list.findIndex((i) => i.key === cur.key);
    next = list[Math.max(0, Math.min(list.length - 1, idx + dir))];
  }
  goTo(next, { play: app.settings.autoPlayNext });
}

// ── View ───────────────────────────────────────────────────────────────

export function setView(start, end) {
  const minSpan = 1.5;
  let span = Math.max(minSpan, Math.min(app.duration, end - start));
  start = Math.max(0, Math.min(app.duration - span, start));
  app.view = { start, end: start + span };
  emit('view');
}

// ── Settings, lists, levelling ─────────────────────────────────────────

export function updateSettings(patch, { reanalyze = false, relevel = false } = {}) {
  Object.assign(app.settings, patch);
  saveSettings(app.settings);
  if (reanalyze) analyze();
  if (relevel) replanLevel();
  persist();
  emit('settings');
}

export function updateLists(lists) {
  app.lists = lists;
  saveLists(lists);
  analyze();
}

export function replanLevel() {
  const L = app.settings.level;
  app.level = app.env ? planLevel(app.env, { ...L, gateDb: Math.max(-70, threshold()) }) : null;
  emit('level');
}

// ── Autosave ───────────────────────────────────────────────────────────

let saveTimer = null;
export function persist() {
  if (!app.file) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveProject(app.file, projectData()), 400);
}

export function projectData() {
  return {
    file: app.file?.name, duration: app.duration,
    cuts: app.edits.snapshot(), ignored: [...app.ignored],
    thresholdDb: app.settings.thresholdDb,
  };
}

export function applyProjectData(d) {
  app.edits.checkpoint();
  app.edits.restore(d.cuts || []);
  app.ignored = new Set(d.ignored || []);
  if (typeof d.thresholdDb === 'number') app.settings.thresholdDb = d.thresholdDb;
  analyze();
  app.edits.emit();
}

export function fmtTime(t, ms = false) {
  if (!isFinite(t)) t = 0;
  const neg = t < 0; t = Math.abs(t);
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  const ss = ms ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0');
  return (neg ? '-' : '') + (h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`);
}
