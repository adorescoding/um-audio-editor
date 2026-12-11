// Settings and word lists, kept in the browser (localStorage) so they carry
// over between episodes. Per-episode edits are saved separately (project.js).

const SETTINGS_KEY = 'pe:settings:v1';
const LISTS_KEY = 'pe:lists:v1';

export const DEFAULT_SETTINGS = {
  thresholdDb: null,       // null = use the suggested level for each file
  minPause: 1.0,           // seconds of quiet that count as a long pause
  shortenTo: 0.5,          // what "Shorten" leaves of a pause, seconds
  before: 3,               // listening: seconds before a spot
  after: 3,                // ... and after
  hearEdits: true,         // play with cuts applied
  fillerWithinDb: 14,      // untranscribed sound this close to speech level = possible filler
  wordPad: 0.03,           // extra trimmed around a cut word, seconds
  autoPlayNext: true,      // Next/Prev plays the spot
  layout: 'vertical',      // waveforms as columns down the left, or 'horizontal' across the top
  layoutChosen: false,     // true once the Layout button has been used
  showBreaths: false,
  showSounds: true,
  showPauses: true,
  level: { enabled: false, chunkSeconds: 10, maxBoostDb: 10, maxCutDb: 10, strength: 1 },
};

export const DEFAULT_LISTS = [
  { id: 'fillers', name: 'Fillers', color: '#ffc93c', show: true,
    terms: ['um', 'umm*', 'uh', 'uhh*', 'uhm', 'erm', 'er', 'ah', 'hmm*', 'mm'] },
  { id: 'tics', name: 'Verbal tics', color: '#00a88f', show: true,
    terms: ['like', 'you know', 'i mean', 'kind of', 'sort of', 'basically', 'literally', 'actually'] },
];

// The starting lists' colours before the Zine restyle. Saved lists that
// still have one get the new colour; a colour someone picked is kept.
const OLD_LIST_COLORS = { '#e8a33d': '#ffc93c', '#9a6fe0': '#00a88f' };

// Keep in step with .marker-* in style.css.
export const SOUND_COLOR = '#ff7a29';
export const BREATH_COLOR = '#8c6cff';
export const PAUSE_COLOR = '#3355ff';

function read(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch { return fallback; }
}

export function loadSettings() {
  const s = read(SETTINGS_KEY, {});
  // Every save stores the whole settings object, so older saves carry the
  // old 'horizontal' default. Keep a saved layout only if it was picked.
  if (!s.layoutChosen) delete s.layout;
  // Levelling always starts off; older saves may still have it switched on.
  return { ...structuredClone(DEFAULT_SETTINGS), ...s, level: { ...DEFAULT_SETTINGS.level, ...(s.level || {}), enabled: false } };
}

export function saveSettings(s) {
  // The threshold is per recording; it is saved with the project instead.
  // Levelling is switched on per session, so only its knobs are kept.
  const { thresholdDb, ...rest } = s;
  const { enabled, ...level } = s.level || {};
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...rest, level }));
}

export function loadLists() {
  const l = read(LISTS_KEY, null);
  if (!Array.isArray(l) || !l.length) return structuredClone(DEFAULT_LISTS);
  for (const list of l) if (OLD_LIST_COLORS[list.color]) list.color = OLD_LIST_COLORS[list.color];
  return l;
}

export function saveLists(l) { localStorage.setItem(LISTS_KEY, JSON.stringify(l)); }

export function resetLists() { localStorage.removeItem(LISTS_KEY); return structuredClone(DEFAULT_LISTS); }

// Per-episode autosave: cuts, skipped spots, threshold. Kept only for as long
// as the tab is open (sessionStorage), so a reload doesn't lose work but
// nothing stays on the device once the tab is closed. Keyed by file name and
// size, so reopening the same file in the same tab picks up where it left off.
const PROJECT_PREFIX = 'pe:project:';

export function projectKey(file) { return `${PROJECT_PREFIX}${file.name}:${file.size}`; }

export function loadProject(file) {
  try { return JSON.parse(sessionStorage.getItem(projectKey(file))) ?? null; }
  catch { return null; }
}

export function saveProject(file, data) {
  try { sessionStorage.setItem(projectKey(file), JSON.stringify({ ...data, savedAt: Date.now() })); }
  catch (e) { console.warn('Autosave failed', e); }
}

export function forgetProject(file) {
  try { sessionStorage.removeItem(projectKey(file)); } catch { /* storage unavailable */ }
}

// Older versions kept episodes in localStorage, which never expires. Remove
// any left over from them.
export function clearOldSavedEpisodes() {
  try {
    const old = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(PROJECT_PREFIX)) old.push(k);
    }
    for (const k of old) localStorage.removeItem(k);
  } catch { /* storage unavailable */ }
}
