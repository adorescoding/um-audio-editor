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
  { id: 'fillers', name: 'Fillers', color: '#e8a33d', show: true,
    terms: ['um', 'umm*', 'uh', 'uhh*', 'uhm', 'erm', 'er', 'ah', 'hmm*', 'mm'] },
  { id: 'tics', name: 'Verbal tics', color: '#9a6fe0', show: true,
    terms: ['like', 'you know', 'i mean', 'kind of', 'sort of', 'basically', 'literally', 'actually'] },
];

export const SOUND_COLOR = '#e0607e';
export const BREATH_COLOR = '#3fa7b8';
export const PAUSE_COLOR = '#4d84e8';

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
  return { ...structuredClone(DEFAULT_SETTINGS), ...s, level: { ...DEFAULT_SETTINGS.level, ...(s.level || {}) } };
}

export function saveSettings(s) {
  // The threshold is per recording; it is saved with the project instead.
  const { thresholdDb, ...rest } = s;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(rest));
}

export function loadLists() {
  const l = read(LISTS_KEY, null);
  return Array.isArray(l) && l.length ? l : structuredClone(DEFAULT_LISTS);
}

export function saveLists(l) { localStorage.setItem(LISTS_KEY, JSON.stringify(l)); }

export function resetLists() { localStorage.removeItem(LISTS_KEY); return structuredClone(DEFAULT_LISTS); }

// Per-episode autosave: cuts, skipped spots, threshold. Keyed by file name
// and size, so opening the same file again picks up where it left off.
export function projectKey(file) { return `pe:project:${file.name}:${file.size}`; }

export function loadProject(file) { return read(projectKey(file), null); }

export function saveProject(file, data) {
  try { localStorage.setItem(projectKey(file), JSON.stringify({ ...data, savedAt: Date.now() })); }
  catch (e) { console.warn('Autosave failed', e); }
}

export function forgetProject(file) { localStorage.removeItem(projectKey(file)); }
