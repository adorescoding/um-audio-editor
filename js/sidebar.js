// The right-hand panel: Review (what was found, and what to do with it),
// Word lists (what to search the transcript for), Settings, and Volume.

import { app, on, emit, category, itemStatus, itemByKey, cutItem, restoreItem, shortenPause, toggleSkip,
  bulk, goTo, playAround, step, updateSettings, updateLists, fmtTime, threshold, analyze } from './app.js';
import { resetLists } from './settings.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export class Sidebar {
  constructor(root) {
    this.root = root;
    this.tab = 'review';
    this.open = new Set();
    root.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => this.show(b.dataset.tab)));
    this.panes = {
      review: root.querySelector('#pane-review'),
      lists: root.querySelector('#pane-lists'),
      settings: root.querySelector('#pane-settings'),
      volume: root.querySelector('#pane-volume'),
    };
    on('analysis', () => { this.renderReview(); if (this.tab === 'settings') this.renderSettings(); });
    on('edits', () => this.refreshReview());
    on('current', () => { this.ensureOpen(); this.refreshReview(); this.scrollToCurrent(); });
    on('level', () => { if (this.tab === 'volume') this.renderVolume(); });
    this.panes.review.addEventListener('click', (e) => this.reviewClick(e));
  }

  show(tab) {
    this.tab = tab;
    this.root.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    for (const [k, p] of Object.entries(this.panes)) p.hidden = k !== tab;
    if (tab === 'review') this.renderReview();
    if (tab === 'lists') this.renderLists();
    if (tab === 'settings') this.renderSettings();
    if (tab === 'volume') this.renderVolume();
  }

  // ── Review ────────────────────────────────────────────────────────────

  ensureOpen() {
    const it = itemByKey(app.current);
    if (it && !this.open.has(it.cat)) { this.open.add(it.cat); this.renderReview(); }
  }

  renderReview() {
    const p = this.panes.review;
    if (!app.categories.length) { p.innerHTML = ''; return; }
    const cur = itemByKey(app.current);
    const active = category(app.activeCat);
    let html = `<div class="nav-bar">
        <div class="nav-title">Step through <select id="navCat">${app.categories
          .map((c) => `<option value="${c.id}" ${c.id === app.activeCat ? 'selected' : ''}>${esc(c.name)} (${c.items.length})</option>`).join('')}</select></div>
        <div class="nav-buttons">
          <button class="btn" data-act="prev" title="Previous (P)">◀ Prev</button>
          <span class="nav-pos" id="navPos"></span>
          <button class="btn" data-act="next" title="Next (N)">Next ▶</button>
        </div>
        <label class="check small"><input type="checkbox" id="autoPlay" ${app.settings.autoPlayNext ? 'checked' : ''}> Play each one as I step to it</label>
      </div>`;
    for (const cat of app.categories) {
      const isOpen = this.open.has(cat.id);
      const isPause = cat.kind === 'pause';
      html += `<section class="cat ${isOpen ? 'open' : ''}" data-cat="${cat.id}" style="--c:${cat.color}">
        <header>
          <label class="eye" title="Show on the waveform and transcript"><input type="checkbox" data-act="show" ${cat.show ? 'checked' : ''}><span class="swatch"></span></label>
          <button class="cat-name" data-act="toggle">${esc(cat.name)} <span class="count" data-count></span><span class="chev">▸</span></button>
        </header>
        ${cat.hint ? `<p class="hint">${esc(cat.hint)}</p>` : ''}
        <div class="cat-actions">
          ${isPause
            ? `<button class="btn" data-act="bulk-shorten">Shorten all to ${app.settings.shortenTo.toFixed(1)} s</button>`
            : `<button class="btn" data-act="bulk-cut">Cut all</button>`}
          <button class="btn ghost" data-act="bulk-restore">Restore all</button>
        </div>
        <ol class="items">${isOpen ? cat.items.map((it) => this.rowHtml(it, cat)).join('') : ''}</ol>
        ${isOpen && !cat.items.length ? '<p class="none">Nothing found.</p>' : ''}
      </section>`;
    }
    p.innerHTML = html;
    p.querySelector('#navCat').addEventListener('change', (e) => { app.activeCat = e.target.value; this.refreshReview(); });
    p.querySelector('#autoPlay').addEventListener('change', (e) => updateSettings({ autoPlayNext: e.target.checked }));
    this.refreshReview();
  }

  rowHtml(it, cat) {
    let label;
    if (it.kind === 'word') label = `<span class="ctx">${esc(it.text.pre)}</span> <mark>${esc(it.text.mid)}</mark> <span class="ctx">${esc(it.text.post)}</span>`;
    else if (it.kind === 'sound') label = `<span class="ctx">${esc(it.text.pre)}</span> <mark>${(it.end - it.start).toFixed(2)}s sound</mark> <span class="ctx">${esc(it.text.post)}</span>`;
    else label = `<mark>${(it.end - it.start).toFixed(1)} s pause</mark>`;
    const isPause = it.kind === 'pause';
    return `<li class="item" data-key="${it.key}">
      <button class="play" data-act="play" title="Listen (${app.settings.before}s before to ${app.settings.after}s after)">▶</button>
      <button class="where" data-act="go"><span class="time">${fmtTime(it.start)}</span><span class="label">${label}</span></button>
      <span class="acts">
        ${isPause ? `<button class="btn tiny" data-act="shorten" title="Leave ${app.settings.shortenTo.toFixed(1)} s of it">Shorten</button>` : ''}
        <button class="btn tiny" data-act="cut">${isPause ? 'Remove' : 'Cut'}</button>
        <button class="btn tiny ghost" data-act="restore">Restore</button>
        <button class="btn tiny ghost" data-act="skip" title="Keep it, and skip it when stepping through and in Cut all">Keep</button>
      </span>
    </li>`;
  }

  refreshReview() {
    const p = this.panes.review;
    for (const sec of p.querySelectorAll('section.cat')) {
      const cat = category(sec.dataset.cat);
      if (!cat) continue;
      let nCut = 0, nKept = 0;
      for (const it of cat.items) { const st = itemStatus(it); if (st === 'cut' || st === 'shortened') nCut++; else if (st === 'skipped') nKept++; }
      const count = sec.querySelector('[data-count]');
      count.textContent = cat.items.length ? `${cat.items.length}${nCut ? ` · ${nCut} ${cat.kind === 'pause' ? 'fixed' : 'cut'}` : ''}${nKept ? ` · ${nKept} kept` : ''}` : '0';
      for (const li of sec.querySelectorAll('li.item')) {
        const it = itemByKey(li.dataset.key);
        if (!it) continue;
        const st = itemStatus(it);
        li.dataset.status = st;
        li.classList.toggle('current', it.key === app.current);
        li.querySelector('[data-act=skip]').textContent = st === 'skipped' ? 'Unkeep' : 'Keep';
      }
    }
    const pos = p.querySelector('#navPos');
    const cat = category(app.activeCat);
    if (pos && cat) {
      const idx = cat.items.findIndex((i) => i.key === app.current);
      pos.textContent = idx >= 0 ? `${idx + 1} of ${cat.items.length}` : `${cat.items.length} found`;
    }
    const sel = p.querySelector('#navCat');
    if (sel && sel.value !== app.activeCat && app.activeCat) sel.value = app.activeCat;
  }

  scrollToCurrent() {
    const li = this.panes.review.querySelector(`li.item[data-key="${CSS.escape(app.current || '')}"]`);
    if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  reviewClick(e) {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    const sec = b.closest('section.cat');
    const li = b.closest('li.item');
    const it = li ? itemByKey(li.dataset.key) : null;
    if (act === 'prev') return step(-1);
    if (act === 'next') return step(1);
    if (act === 'toggle') {
      const id = sec.dataset.cat;
      this.open.has(id) ? this.open.delete(id) : this.open.add(id);
      app.activeCat = id;
      return this.renderReview();
    }
    if (act === 'show') {
      const id = sec.dataset.cat, show = b.checked;
      const list = app.lists.find((l) => l.id === id);
      if (list) { list.show = show; updateLists(app.lists); }
      else {
        const key = { sounds: 'showSounds', breaths: 'showBreaths', pauses: 'showPauses' }[id];
        updateSettings({ [key]: show }, { reanalyze: true });
      }
      return;
    }
    if (act === 'bulk-cut' || act === 'bulk-shorten' || act === 'bulk-restore') {
      const cat = category(sec.dataset.cat);
      if (act === 'bulk-cut' && cat.items.length > 20 &&
        !confirm(`Cut all ${cat.items.length} "${cat.name}"? Spots you marked Keep are left alone, and Undo (Ctrl+Z) puts them all back.`)) return;
      bulk(sec.dataset.cat, act.slice(5));
      return;
    }
    if (!it) return;
    if (act === 'play') { goTo(it); playAround(it); }
    if (act === 'go') goTo(it, { play: false });
    if (act === 'cut') cutItem(it);
    if (act === 'restore') restoreItem(it);
    if (act === 'shorten') shortenPause(it);
    if (act === 'skip') toggleSkip(it);
  }

  // ── Word lists ────────────────────────────────────────────────────────

  renderLists() {
    const p = this.panes.lists;
    p.innerHTML = `<p class="hint">The transcript is searched for every word and phrase here. Matching ignores capitals and
      punctuation. End a word with <code>*</code> to match any ending: <code>umm*</code> finds umm and ummmm.</p>
      ${app.lists.map((l, i) => `<section class="list" data-i="${i}">
        <header>
          <input type="color" value="${l.color}" data-f="color" title="Highlight colour">
          <input class="list-name" value="${esc(l.name)}" data-f="name">
          <button class="btn tiny ghost" data-act="del-list" title="Delete this list">Delete</button>
        </header>
        <div class="chips">${l.terms.map((t, k) => `<span class="chip">${esc(t)}<button data-act="del-term" data-k="${k}" title="Remove">×</button></span>`).join('')}</div>
        <form data-act="add-term"><input placeholder="Add a word or phrase…" aria-label="Add a word or phrase"><button class="btn tiny">Add</button></form>
      </section>`).join('')}
      <div class="row"><button class="btn" data-act="add-list">+ New list</button>
      <button class="btn ghost" data-act="reset-lists">Reset to the starting lists</button></div>`;
    const save = () => { updateLists(app.lists); };
    p.querySelectorAll('section.list').forEach((sec) => {
      const l = app.lists[+sec.dataset.i];
      sec.querySelector('[data-f=color]').addEventListener('change', (e) => { l.color = e.target.value; save(); });
      sec.querySelector('[data-f=name]').addEventListener('change', (e) => { l.name = e.target.value.trim() || 'Untitled'; save(); });
      sec.querySelector('form').addEventListener('submit', (e) => {
        e.preventDefault();
        const inp = e.target.querySelector('input');
        const terms = inp.value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        for (const t of terms) if (!l.terms.includes(t)) l.terms.push(t);
        save();
        this.renderLists();
        this.panes.lists.querySelector(`section.list[data-i="${sec.dataset.i}"] form input`)?.focus();
      });
      sec.addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        if (b.dataset.act === 'del-term') { l.terms.splice(+b.dataset.k, 1); save(); this.renderLists(); }
        if (b.dataset.act === 'del-list' && confirm(`Delete the list "${l.name}"?`)) { app.lists.splice(+sec.dataset.i, 1); save(); this.renderLists(); }
      });
    });
    p.querySelector('[data-act=add-list]').addEventListener('click', () => {
      // More riso-style inks, distinct from the built-in lists' colours.
      const hues = ['#ff6c2f', '#c86bfa', '#7bc043', '#e8423f', '#2fb4e0'];
      app.lists.push({ id: `list${Date.now()}`, name: 'My words', color: hues[app.lists.length % hues.length], show: true, terms: [] });
      save(); this.renderLists();
      const inputs = this.panes.lists.querySelectorAll('section.list form input');
      inputs[inputs.length - 1]?.focus();
    });
    p.querySelector('[data-act=reset-lists]').addEventListener('click', () => {
      if (!confirm('Replace your lists with the starting ones?')) return;
      updateLists(resetLists()); this.renderLists();
    });
  }

  // ── Settings ──────────────────────────────────────────────────────────

  renderSettings() {
    const p = this.panes.settings;
    const S = app.settings, L = app.levels;
    const th = threshold();
    p.innerHTML = `
      <h3>What counts as silence</h3>
      <p class="hint">Recordings are never truly silent: there's always some hiss or room noise. Anything quieter than this
        line counts as silence. It's the dashed teal line on the waveform.</p>
      <canvas id="hist" class="hist"></canvas>
      <div class="field"><label><span>Silence level</span> <b id="thVal">${th} dB</b></label>
        <input type="range" id="th" min="-95" max="-20" step="1" value="${th}">
        <div class="row small">Background noise ≈ ${L.floor.toFixed(0)} dB · talking ≈ ${L.speech.toFixed(0)} dB
          <button class="btn tiny ghost" id="thAuto" ${S.thresholdDb == null ? 'disabled' : ''}>Use suggested (${L.suggested} dB)</button></div>
      </div>
      <div class="field"><label><span>Shortest pause to flag</span> <b id="mpVal">${S.minPause.toFixed(1)} s</b></label>
        <input type="range" id="mp" min="0.3" max="5" step="0.1" value="${S.minPause}"></div>
      <div class="field"><label><span>"Shorten" leaves this much of a pause</span> <b id="stVal">${S.shortenTo.toFixed(1)} s</b></label>
        <input type="range" id="st" min="0.1" max="2" step="0.05" value="${S.shortenTo}"></div>

      <h3>Listening</h3>
      <div class="field"><label><span>Start playing this long before a spot</span> <b id="bfVal">${S.before} s</b></label>
        <input type="range" id="bf" min="0" max="10" step="0.5" value="${S.before}"></div>
      <div class="field"><label><span>…and stop this long after it</span> <b id="afVal">${S.after} s</b></label>
        <input type="range" id="af" min="0" max="10" step="0.5" value="${S.after}"></div>
      <label class="check"><input type="checkbox" id="he" ${S.hearEdits ? 'checked' : ''}> Play with my cuts applied (same as the H key)</label>

      <h3>Sounds with no word</h3>
      <p class="hint">A sound between words counts as a possible filler when its peak is within this much of normal talking level.
        Anything quieter goes under Breaths.</p>
      <div class="field"><label><span>Within this much of talking level</span> <b id="fwVal">${S.fillerWithinDb} dB</b></label>
        <input type="range" id="fw" min="4" max="30" step="1" value="${S.fillerWithinDb}"></div>

      <h3>Cutting words</h3>
      <div class="field"><label><span>Trim this much extra around a cut word</span> <b id="wpVal">${Math.round(S.wordPad * 1000)} ms</b></label>
        <input type="range" id="wp" min="0" max="0.15" step="0.005" value="${S.wordPad}"></div>
      ${app.format === 'phrase-timed' ? `<p class="hint warn">This captions file only times whole phrases, not single words, so word
        positions are estimates from the audio. Check cuts by ear and nudge the handles.</p>` : ''}
    `;
    this.drawHist();
    const bind = (id, fmt, apply) => {
      const el = p.querySelector('#' + id), val = p.querySelector('#' + id + 'Val');
      el.addEventListener('input', () => { val.textContent = fmt(+el.value); });
      el.addEventListener('change', () => apply(+el.value));
    };
    bind('th', (v) => `${v} dB`, (v) => { updateSettings({ thresholdDb: v }, { reanalyze: true, relevel: true }); this.renderSettings(); });
    p.querySelector('#th').addEventListener('input', (e) => { this.drawHist(+e.target.value); });
    p.querySelector('#thAuto').addEventListener('click', () => { updateSettings({ thresholdDb: null }, { reanalyze: true, relevel: true }); this.renderSettings(); });
    bind('mp', (v) => `${v.toFixed(1)} s`, (v) => updateSettings({ minPause: v }, { reanalyze: true }));
    bind('st', (v) => `${v.toFixed(1)} s`, (v) => { updateSettings({ shortenTo: v }); });
    bind('bf', (v) => `${v} s`, (v) => updateSettings({ before: v }));
    bind('af', (v) => `${v} s`, (v) => updateSettings({ after: v }));
    bind('fw', (v) => `${v} dB`, (v) => updateSettings({ fillerWithinDb: v }, { reanalyze: true }));
    bind('wp', (v) => `${Math.round(v * 1000)} ms`, (v) => updateSettings({ wordPad: v }, { reanalyze: true }));
    p.querySelector('#he').addEventListener('change', (e) => updateSettings({ hearEdits: e.target.checked }));
  }

  // How much of the recording sits at each loudness, with the floor, the
  // talking level and the threshold marked. Makes the threshold choice
  // something you can see instead of a number to guess.
  drawHist(thOverride) {
    const c = this.panes.settings.querySelector('#hist');
    if (!c || !app.env) return;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    if (W < 2 || H < 2) return;
    c.width = W * dpr; c.height = H * dpr;
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const lo = -100, hi = 0, bins = 100;
    const h = new Array(bins).fill(0);
    for (const v of app.env.db) { const b = Math.floor((v - lo) / (hi - lo) * bins); if (b >= 1 && b < bins) h[b]++; }
    const max = Math.max(...h);
    const th = thOverride ?? threshold();
    const x = (db) => (db - lo) / (hi - lo) * W;
    for (let b = 0; b < bins; b++) {
      const db = lo + (b + 0.5) * (hi - lo) / bins;
      g.fillStyle = db < th ? '#ffb3cd' : '#3355ff';
      const bh = Math.sqrt(h[b] / max) * (H - 16);
      g.fillRect(x(lo + b * (hi - lo) / bins), H - 14 - bh, W / bins - 0.5, bh);
    }
    g.fillStyle = '#00a88f'; g.fillRect(x(th) - 1, 0, 2, H - 14);
    g.font = '10px "Space Grotesk", system-ui, sans-serif'; g.fillStyle = '#555';
    g.fillText('silence', 4, H - 3);
    g.textAlign = 'right'; g.fillText('talking', W - 4, H - 3);
  }

  // ── Volume ────────────────────────────────────────────────────────────

  renderVolume() {
    const p = this.panes.volume;
    const L = app.settings.level;
    const plan = app.level;
    let spread = '';
    if (plan) {
      const judged = plan.chunks.filter((c) => c.db != null && !c.filled);
      const sd = (arr) => { const m = arr.reduce((a, b) => a + b, 0) / arr.length; return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length); };
      const before = judged.map((c) => c.db), after = judged.map((c) => c.db + c.gainDb);
      const gains = plan.chunks.map((c) => c.gainDb);
      if (judged.length > 1) spread = `<p class="small">Across ${judged.length} chunks, loudness varies by about ±${sd(before).toFixed(1)} dB now,
        and ±${sd(after).toFixed(1)} dB after levelling. Gains run from ${Math.min(...gains).toFixed(1)} to +${Math.max(...gains).toFixed(1)} dB.</p>`;
    }
    p.innerHTML = `
      <p class="hint">Evens out loudness across the episode: it splits the audio into chunks, measures how loud the talking
        is in each (ignoring pauses and background noise), and turns each chunk up or down toward the episode's average.
        Good for when someone leans away from the mic or a guest is quieter.</p>
      <label class="check big"><input type="checkbox" id="lvOn" ${L.enabled ? 'checked' : ''}> Level the volume</label>
      <p class="hint">When on, playback and the exported audio both use it, and the green line on the overview shows how much each part is turned up or down.</p>
      <div class="field"><label><span>Chunk length</span> <b id="lcVal">${L.chunkSeconds} s</b></label>
        <input type="range" id="lc" min="2" max="60" step="1" value="${L.chunkSeconds}">
        <div class="small">Shorter reacts faster. Too short starts to flatten natural emphasis.</div></div>
      <div class="field"><label><span>Turn up by at most</span> <b id="lbVal">${L.maxBoostDb} dB</b></label>
        <input type="range" id="lb" min="1" max="20" step="1" value="${L.maxBoostDb}"></div>
      <div class="field"><label><span>Turn down by at most</span> <b id="lmVal">${L.maxCutDb} dB</b></label>
        <input type="range" id="lm" min="1" max="20" step="1" value="${L.maxCutDb}"></div>
      <div class="field"><label><span>Strength</span> <b id="lsVal">${Math.round(L.strength * 100)}%</b></label>
        <input type="range" id="ls" min="0.1" max="1" step="0.05" value="${L.strength}">
        <div class="small">100% brings every chunk all the way to the average.</div></div>
      ${spread}
      <p class="small">Peaks are never pushed above −0.5 dB, so levelling can't make anything clip.</p>`;
    const set = (patch) => updateSettings({ level: { ...app.settings.level, ...patch } }, { relevel: true });
    p.querySelector('#lvOn').addEventListener('change', (e) => set({ enabled: e.target.checked }));
    const bind = (id, key, fmt) => {
      const el = p.querySelector('#' + id), val = p.querySelector('#' + id + 'Val');
      el.addEventListener('input', () => { val.textContent = fmt(+el.value); });
      el.addEventListener('change', () => set({ [key]: +el.value }));
    };
    bind('lc', 'chunkSeconds', (v) => `${v} s`);
    bind('lb', 'maxBoostDb', (v) => `${v} dB`);
    bind('lm', 'maxCutDb', (v) => `${v} dB`);
    bind('ls', 'strength', (v) => `${Math.round(v * 100)}%`);
  }
}
