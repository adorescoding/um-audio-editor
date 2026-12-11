// Start-up: the open screen, the top bar, keyboard shortcuts, export, and
// the animation loop that moves the playhead.

import { app, on, emit, openEpisode, togglePlay, stopPlayback, playFrom, playAround, step, cutSelection,
  itemByKey, itemStatus, cutItem, restoreItem, shortenPause, toggleSkip, setView, updateSettings,
  fmtTime, projectData, applyProjectData, category } from './app.js';
import { Overview, Detail } from './waveform.js';
import { Transcript } from './transcript.js';
import { Sidebar } from './sidebar.js';
import { renderWav, audacityLabels, editedVtt } from './export.js';
import { forgetProject, clearOldSavedEpisodes } from './settings.js';

clearOldSavedEpisodes();

const $ = (id) => document.getElementById(id);

// ── Start screen ───────────────────────────────────────────────────────

let audioFile = null, capsFile = null;

const isCaptions = (f) => /\.(vtt|srt|txt)$/i.test(f.name);
function setFiles(files) {
  for (const f of files) {
    if (isCaptions(f)) capsFile = f;
    else audioFile = f;
  }
  $('audioName').textContent = audioFile ? audioFile.name : 'MP3, WAV, M4A…';
  $('capsName').textContent = capsFile ? capsFile.name : '.vtt or .srt';
  $('slotAudio').classList.toggle('filled', !!audioFile);
  $('slotCaps').classList.toggle('filled', !!capsFile);
  $('openBtn').disabled = !audioFile;
  $('startStatus').textContent = '';
  $('startStatus').classList.remove('error');
}

$('pickAudio').addEventListener('click', () => $('audioInput').click());
$('pickCaps').addEventListener('click', () => $('capsInput').click());
// Cleared after each pick: choosing the same file again (after going back to the start) would
// otherwise fire no change event and look like nothing happened.
$('audioInput').addEventListener('change', (e) => { setFiles(e.target.files); e.target.value = ''; });
$('capsInput').addEventListener('change', (e) => { setFiles(e.target.files); e.target.value = ''; });
const drop = $('drop');
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
drop.addEventListener('drop', (e) => setFiles(e.dataTransfer.files));
// Dropping anywhere on the start page works too.
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => { e.preventDefault(); if (!$('start').hidden) setFiles(e.dataTransfer.files); });

$('openBtn').addEventListener('click', open);

async function open() {
  const status = $('startStatus');
  status.classList.remove('error');
  $('openBtn').disabled = true;
  try {
    const capsText = capsFile ? await capsFile.text() : null;
    // ?decode=legacy or ?decode=whole forces the fallback readers, for testing.
    const prefer = new URLSearchParams(location.search).get('decode') || undefined;
    const { restored } = await openEpisode(audioFile, capsText, capsFile?.name, (s) => { status.textContent = s; }, { prefer });
    showEditor();
    if (restored?.cuts?.length) {
      toast(`Picked up where you left off (${restored.cuts.length} cut${restored.cuts.length === 1 ? '' : 's'}, saved ${new Date(restored.savedAt).toLocaleString()}).`,
        { action: 'Start over', onAction: () => {
          if (!confirm('Throw away the saved cuts for this episode? (Undo can still bring them back until you close the page.)')) return;
          app.edits.checkpoint(); app.edits.restore([]); app.ignored.clear(); forgetProject(app.file); app.edits.emit();
        } });
    }
  } catch (err) {
    console.error(err);
    status.classList.add('error');
    status.textContent = err.message || String(err);
  } finally {
    $('openBtn').disabled = false;
  }
}

// ── Editor ─────────────────────────────────────────────────────────────

let overview, detail, transcript, sidebar;

function showEditor() {
  $('start').hidden = true;
  $('editor').hidden = false;
  $('fileName').textContent = app.file.name + (app.captionsName ? ` + ${app.captionsName}` : '  (no transcript)');
  $('clockLen').textContent = fmtTime(app.duration);
  $('hearEdits').checked = app.settings.hearEdits;
  if (!overview) {
    overview = new Overview($('overview'));
    detail = new Detail($('detail'), $('tip'));
    transcript = new Transcript($('transcript'));
    sidebar = new Sidebar($('side'));
    wireEditor();
  }
  // The views build from these events; fire them once now they exist.
  emit('analysis');
  emit('level');
  emit('view');
  sidebar.show('review');
  updateTop();
  applyLayout();
  // The canvases draw their labels in the page font; redraw if it was still loading.
  document.fonts?.ready.then(applyLayout);
}

function wireEditor() {
  $('playBtn').addEventListener('click', togglePlay);
  $('hearEdits').addEventListener('change', (e) => setHearEdits(e.target.checked));
  $('undoBtn').addEventListener('click', () => app.edits.undo());
  $('redoBtn').addEventListener('click', () => app.edits.redo());
  $('zoomIn').addEventListener('click', () => detail.zoom(0.6));
  $('zoomOut').addEventListener('click', () => detail.zoom(1 / 0.6));
  $('helpBtn').addEventListener('click', () => $('helpDlg').showModal());
  $('layoutBtn').addEventListener('click', () => {
    updateSettings({ layout: app.settings.layout === 'vertical' ? 'horizontal' : 'vertical' });
    applyLayout();
  });
  $('exportBtn').addEventListener('click', openExport);
  $('brandBtn').addEventListener('click', () => {
    stopPlayback();
    $('editor').hidden = true;
    $('start').hidden = false;
    setFiles([]);
  });
  on('edits', updateTop);
  on('edits', updateSelBar);
  on('selection', updateSelBar);
  on('current', updateSelBar);
  on('playstate', () => { $('playBtn').textContent = app.player.playing ? '❚❚' : '▶'; if (!app.player.playing) transcript.clearFollow(); });
  on('seek', () => playFrom(app.playhead));
  on('settings', () => { $('hearEdits').checked = app.settings.hearEdits; });
  window.addEventListener('keydown', keydown);
  window.addEventListener('beforeunload', () => { stopPlayback(); });
  requestAnimationFrame(frame);
}

// Waveforms across the top, or as columns down the left side.
function applyLayout() {
  $('editor').classList.toggle('vertical', app.settings.layout === 'vertical');
  // Redraw once the new sizes have been laid out.
  requestAnimationFrame(() => { overview.cache = null; overview.draw(); detail.draw(); });
}

function setHearEdits(v) {
  const wasPlaying = app.player.playing;
  const pos = app.player.position();
  updateSettings({ hearEdits: v });
  if (wasPlaying && pos != null) playFrom(pos);
  toast(v ? 'Playing with your cuts applied.' : 'Playing the original, without cuts.', { ms: 1600 });
}

function updateTop() {
  if (!app.edits) return;
  const cut = app.edits.totalCut();
  $('editedInfo').innerHTML = cut > 0
    ? `${app.edits.cuts.length} cut${app.edits.cuts.length === 1 ? '' : 's'} · <b>${fmtTime(cut, true)}</b> removed · new length ${fmtTime(app.edits.editedDuration())}`
    : 'No cuts yet';
  $('undoBtn').disabled = !app.edits.undoStack.length;
  $('redoBtn').disabled = !app.edits.redoStack.length;
}

// The little bar over the waveform: what you can do with the selection or
// the selected cut.
function updateSelBar() {
  const bar = $('selBar');
  const c = app.selectedCut != null ? app.edits.byId(app.selectedCut) : null;
  if (app.selection) {
    const { start, end } = app.selection;
    bar.innerHTML = `<span>${fmtTime(start, true)} – ${fmtTime(end, true)} <span class="dim">(${(end - start).toFixed(2)} s)</span></span>
      <button class="btn tiny" data-a="play">▶ Play</button>
      <button class="btn tiny danger" data-a="cut">Cut <kbd>X</kbd></button>
      <button class="btn tiny ghost" data-a="clear">Clear</button>`;
    bar.hidden = false;
  } else if (c) {
    bar.innerHTML = `<span>Cut ${fmtTime(c.start, true)} – ${fmtTime(c.end, true)} <span class="dim">(${(c.end - c.start).toFixed(2)} s)</span></span>
      <button class="btn tiny" data-a="hear">▶ Hear around it</button>
      <button class="btn tiny" data-a="restore">Restore <kbd>X</kbd></button>`;
    bar.hidden = false;
  } else bar.hidden = true;
  bar.onclick = (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'play' && app.selection) { app.player.gain = null; playSeg(app.selection.start, app.selection.end, false); }
    if (a === 'cut') cutSelection();
    if (a === 'clear') { app.selection = null; emit('selection'); }
    if (a === 'hear' && c) playAround({ start: c.start, end: c.end });
    if (a === 'restore' && c) { app.edits.remove(c.id); app.selectedCut = null; emit('selection'); }
  };
}

// Play a stretch as-is (a selection is about to be cut, so hear the original).
function playSeg(a, b) {
  app.player.play([{ start: a, end: b }], { onEnd: () => emit('playstate') });
  emit('playstate');
}

// ── Keyboard ───────────────────────────────────────────────────────────

function keydown(e) {
  if ($('editor').hidden) return;
  if (document.querySelector('dialog[open]')) return;
  const tag = e.target.tagName;
  if (tag === 'INPUT' && !['checkbox', 'range', 'color'].includes(e.target.type) || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  const cur = itemByKey(app.current);
  if (mod && k.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? app.edits.redo() : app.edits.undo(); return; }
  if (mod && k.toLowerCase() === 'y') { e.preventDefault(); app.edits.redo(); return; }
  if (mod) return;
  switch (k) {
    case ' ': e.preventDefault(); togglePlay(); break;
    case 'n': case 'N': step(1); break;
    case 'p': case 'P': step(-1); break;
    case 'l': case 'L': if (cur) playAround(cur); break;
    case 'c': case 'C':
      if (cur) { const st = itemStatus(cur); st === 'cut' || st === 'shortened' ? restoreItem(cur) : cutItem(cur); }
      break;
    case 's': case 'S': if (cur?.kind === 'pause') shortenPause(cur); break;
    case 'k': case 'K': if (cur) toggleSkip(cur); break;
    case 'h': case 'H': setHearEdits(!app.settings.hearEdits); break;
    case 'x': case 'X': case 'Delete': case 'Backspace':
      if (app.selection) { e.preventDefault(); cutSelection(); }
      else if (app.selectedCut != null) { e.preventDefault(); app.edits.remove(app.selectedCut); app.selectedCut = null; emit('selection'); }
      break;
    case 'Escape': app.selection = null; app.selectedCut = null; emit('selection'); break;
    case '+': case '=': detail.zoom(0.6); break;
    case '-': case '_': detail.zoom(1 / 0.6); break;
    case 'ArrowLeft': case 'ArrowRight': {
      e.preventDefault();
      const d = k === 'ArrowLeft' ? -2 : 2;
      const pos = app.player.position() ?? app.playhead;
      app.playhead = Math.max(0, Math.min(app.duration, pos + d));
      if (app.player.playing) playFrom(app.playhead);
      followView(app.playhead);
      detail.draw(); overview.draw();
      break;
    }
    case '?': $('helpDlg').showModal(); break;
  }
}

// ── Playhead animation ─────────────────────────────────────────────────

function followView(t) {
  const { start, end } = app.view;
  const span = end - start;
  if (t > end - span * 0.05 || t < start) setView(t - span * 0.1, t - span * 0.1 + span);
}

function frame() {
  if (app.player.playing) {
    const t = app.player.position();
    if (t != null) {
      app.playhead = t;
      $('clockNow').textContent = fmtTime(t);
      followView(t);
      transcript.follow(t);
    }
    overview.draw();
    detail.draw();
  } else if (app.env) {
    $('clockNow').textContent = fmtTime(app.playhead);
  }
  requestAnimationFrame(frame);
}

// ── Export ─────────────────────────────────────────────────────────────

function baseName() { return app.file.name.replace(/\.[^.]+$/, ''); }

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function openExport() {
  stopPlayback();
  $('expVttRow').hidden = !app.words.length;
  $('expLevelNote').textContent = app.settings.level.enabled ? ' and the volume levelled' : '';
  $('expStatus').textContent = '';
  $('exportDlg').showModal();
}

$('expWav').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const status = $('expStatus');
  const name = `${baseName()} (edited).wav`;
  // Where the browser can save straight to a file (Chrome, Edge), the audio
  // is written as it's made and never held in memory; elsewhere it's
  // gathered into one download.
  let handle = null;
  if (window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'WAV audio', accept: { 'audio/wav': ['.wav'] } }] });
    } catch (err) {
      if (err.name === 'AbortError') return;
      handle = null;
    }
  }
  btn.disabled = true;
  let stream = null;
  try {
    const gain = app.settings.level.enabled && app.level ? app.level.gain : null;
    stream = handle ? await handle.createWritable() : null;
    let bytes = 0;
    const blob = await renderWav(app.source, app.edits.kept(), {
      gain, hop: app.env.hop,
      write: stream ? async (buf) => { bytes += buf.byteLength; await stream.write(buf); } : undefined,
      // No setTimeout to yield here: the reads already do, and Chrome slows
      // timers to as little as once a minute while the tab is in the background.
      onProgress: (f) => { status.textContent = `Building the audio… ${Math.round(f * 100)}%`; },
    });
    if (stream) { await stream.close(); stream = null; }
    else { bytes = blob.size; download(blob, name); }
    status.textContent = `Done: ${(bytes / 1e6).toFixed(0)} MB, ${fmtTime(app.edits.editedDuration())} long.`;
  } catch (err) {
    console.error(err);
    if (stream) stream.abort().catch(() => {});
    status.textContent = `Export failed: ${err.message}`;
  } finally { btn.disabled = false; }
});

$('expLabels').addEventListener('click', () => {
  if (!app.edits.cuts.length) { $('expStatus').textContent = 'There are no cuts yet.'; return; }
  // Name each cut by what it covers, so it's recognisable in Audacity.
  const regions = app.edits.cuts.map((c) => {
    const inside = app.items.filter((i) => i.start < c.end && i.end > c.start).map((i) => labelFor(i));
    return { start: c.start, end: c.end, label: inside.length ? `cut: ${[...new Set(inside)].join(', ')}` : 'cut' };
  });
  download(new Blob([audacityLabels(regions)], { type: 'text/plain' }), `${baseName()} cuts (Audacity labels).txt`);
  $('expStatus').textContent = `${regions.length} labels saved.`;
});

$('expFound').addEventListener('click', () => {
  const regions = app.items.filter((i) => category(i.cat)?.show !== false)
    .map((i) => ({ start: i.start, end: i.end, label: `${labelFor(i)}${itemStatus(i) === 'skipped' ? ' (keep)' : ''}` }));
  download(new Blob([audacityLabels(regions)], { type: 'text/plain' }), `${baseName()} found (Audacity labels).txt`);
  $('expStatus').textContent = `${regions.length} labels saved.`;
});

function labelFor(i) {
  if (i.kind === 'word') return i.text.mid;
  if (i.kind === 'pause') return `pause ${(i.end - i.start).toFixed(1)}s`;
  return i.cat === 'breaths' ? 'breath?' : 'um? (no word)';
}

$('expVtt').addEventListener('click', () => {
  download(new Blob([editedVtt(app.words, app.edits)], { type: 'text/vtt' }), `${baseName()} (edited).vtt`);
  $('expStatus').textContent = 'Transcript saved.';
});

$('expProject').addEventListener('click', () => {
  const data = { app: 'podcast-editor', version: 1, ...projectData(), lists: app.lists };
  download(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }), `${baseName()} (project).json`);
});
$('impProject').addEventListener('click', () => $('projectInput').click());
$('openProjectBtn').addEventListener('click', () => $('projectInput').click());
$('projectInput').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d.app !== 'podcast-editor') throw new Error("That isn't a project backup from this editor.");
    if (d.file && d.file !== app.file.name && !confirm(`That project was for "${d.file}", but "${app.file.name}" is open. Use it anyway?`)) return;
    applyProjectData(d);
    const msg = `Opened: ${d.cuts?.length ?? 0} cuts.`;
    $('expStatus').textContent = msg;
    if (!$('exportDlg').open) toast(msg);
  } catch (err) {
    $('expStatus').textContent = err.message;
    if (!$('exportDlg').open) toast(err.message);
  }
});

// ── Toast ──────────────────────────────────────────────────────────────

let toastTimer = null;
function toast(msg, { ms = 7000, action, onAction } = {}) {
  const t = $('toast');
  t.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = msg;
  t.appendChild(span);
  if (action) {
    const b = document.createElement('button');
    b.className = 'btn tiny ghost';
    b.textContent = action;
    b.onclick = () => { t.hidden = true; onAction(); };
    t.appendChild(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
