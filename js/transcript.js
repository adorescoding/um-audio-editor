// The transcript as text: found words highlighted in their list's colour,
// cut words struck through, pauses and untranscribed sounds shown as small
// markers between words. Click a word to move there; shift-click a second
// word to select everything between, ready to cut.

import { app, on, emit, category, itemStatus, goTo, setView, itemByKey } from './app.js';

export class Transcript {
  constructor(el) {
    this.el = el;
    this.spans = [];
    this.markers = new Map(); // item key -> element
    this.anchor = null;
    this.lastPlaying = -1;
    on('analysis', () => this.build());
    on('edits', () => this.refresh());
    on('current', () => { this.refresh(); this.scrollToCurrent(); });
    on('settings', () => this.refresh());
    el.addEventListener('click', (e) => this.click(e));
  }

  build() {
    const el = this.el;
    el.innerHTML = '';
    this.spans = [];
    this.markers.clear();
    if (!app.words.length) {
      el.innerHTML = `<div class="empty-transcript"><p><b>No transcript loaded.</b></p>
        <p>Pauses, breaths and volume levelling still work from the waveform above. To find filler words too,
        open this episode again with a captions file (.vtt or .srt) next to the audio.</p></div>`;
      return;
    }
    // Marker items (pauses, sounds) go before the first word that starts after them.
    const markerItems = app.items.filter((i) => i.kind !== 'word');
    let m = 0;
    const frag = document.createDocumentFragment();
    let para = document.createElement('p');
    frag.appendChild(para);
    const addMarker = (it) => {
      const b = document.createElement('button');
      b.className = `marker marker-${it.cat}`;
      b.dataset.key = it.key;
      const len = it.end - it.start;
      b.textContent = it.kind === 'pause' ? `${len.toFixed(1)}s` : it.cat === 'breaths' ? 'breath?' : 'um?';
      b.title = it.kind === 'pause' ? `Pause, ${len.toFixed(1)} s` : `${category(it.cat)?.name}: sound with no word, ${len.toFixed(2)} s`;
      para.appendChild(b);
      para.appendChild(document.createTextNode(' '));
      this.markers.set(it.key, b);
    };
    app.words.forEach((w, i) => {
      while (m < markerItems.length && markerItems[m].start < w.start) {
        const it = markerItems[m++];
        // A long pause starts a new paragraph, which makes a long episode
        // much easier to scan.
        if (it.kind === 'pause' && it.end - it.start >= 2 && para.childNodes.length) {
          addMarker(it);
          para = document.createElement('p');
          frag.appendChild(para);
          continue;
        }
        addMarker(it);
      }
      const s = document.createElement('span');
      s.className = 'w';
      s.textContent = w.text;
      s.dataset.i = i;
      para.appendChild(s);
      para.appendChild(document.createTextNode(' '));
      this.spans.push(s);
    });
    while (m < markerItems.length) addMarker(markerItems[m++]);
    el.appendChild(frag);
    this.refresh();
  }

  refresh() {
    if (!app.words.length) return;
    const wordCat = new Array(app.words.length).fill(null);
    const wordItem = new Array(app.words.length).fill(null);
    for (const cat of app.categories) {
      if (cat.kind !== 'word') continue;
      for (const it of cat.items) for (let k = it.first; k <= it.last; k++) { wordCat[k] = cat; wordItem[k] = it; }
    }
    const cur = app.current;
    this.spans.forEach((s, i) => {
      const w = app.words[i];
      const cat = wordCat[i], it = wordItem[i];
      const mid = (w.start + (w.end ?? w.start + 0.1)) / 2;
      const cut = !!app.edits.cutAt(mid);
      s.classList.toggle('cut', cut);
      if (cat && cat.show) {
        const st = itemStatus(it);
        s.style.setProperty('--hl', cat.color);
        s.classList.add('hl');
        s.classList.toggle('skipped', st === 'skipped');
        s.classList.toggle('current', it.key === cur);
      } else {
        s.classList.remove('hl', 'skipped', 'current');
        s.style.removeProperty('--hl');
      }
    });
    for (const [key, b] of this.markers) {
      const it = itemByKey(key);
      if (!it) continue;
      const cat = category(it.cat);
      b.hidden = !cat?.show;
      const st = itemStatus(it);
      b.dataset.status = st;
      b.classList.toggle('current', key === cur);
      if (it.kind === 'pause' && st === 'shortened') b.textContent = `${(it.end - it.start).toFixed(1)}→${app.settings.shortenTo.toFixed(1)}s`;
      else if (it.kind === 'pause') b.textContent = `${(it.end - it.start).toFixed(1)}s`;
    }
  }

  click(e) {
    const marker = e.target.closest('.marker');
    if (marker) { goTo(itemByKey(marker.dataset.key), { play: true }); return; }
    const s = e.target.closest('.w');
    if (!s) return;
    const i = +s.dataset.i;
    const w = app.words[i];
    if (e.shiftKey && this.anchor != null) {
      const a = Math.min(this.anchor, i), b = Math.max(this.anchor, i);
      const start = Math.max(a > 0 ? app.words[a - 1].end : 0, app.words[a].start - app.settings.wordPad);
      const end = Math.min(b + 1 < app.words.length ? app.words[b + 1].start : app.duration, app.words[b].end + app.settings.wordPad);
      app.selection = { start, end };
      app.selectedCut = null;
      this.markRange(a, b);
      const pad = 2;
      if (start < app.view.start || end > app.view.end) setView(start - pad, Math.max(end + pad, start + 6));
      emit('selection');
      return;
    }
    this.anchor = i;
    this.markRange(i, i);
    // A highlighted word: make its spot current. Otherwise just move there.
    // Either way, if it's playing it carries on playing from the new spot.
    const playing = app.player.playing;
    const it = app.items.find((x) => x.kind === 'word' && i >= x.first && i <= x.last && category(x.cat)?.show);
    if (it) { goTo(it, { play: false }); if (playing) emit('seek'); return; }
    app.playhead = w.start;
    app.selection = null;
    const span = app.view.end - app.view.start;
    if (w.start < app.view.start || w.start > app.view.end) setView(w.start - span / 3, w.start - span / 3 + span);
    emit('selection');
    if (playing) emit('seek');
  }

  markRange(a, b) {
    this.spans.forEach((s, i) => s.classList.toggle('sel', i >= a && i <= b));
  }

  scrollToCurrent() {
    const it = itemByKey(app.current);
    if (!it) return;
    const el = it.kind === 'word' ? this.spans[it.first] : this.markers.get(it.key);
    if (el && !isVisible(el, this.el)) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  // During playback, underline the word being heard.
  follow(t) {
    if (!this.spans.length) return;
    let lo = 0, hi = app.words.length - 1, k = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (app.words[m].start <= t) { k = m; lo = m + 1; } else hi = m - 1; }
    if (k === this.lastPlaying) return;
    if (this.lastPlaying >= 0) this.spans[this.lastPlaying]?.classList.remove('playing');
    this.lastPlaying = k;
    if (k >= 0) {
      const s = this.spans[k];
      s.classList.add('playing');
      if (!isVisible(s, this.el)) s.scrollIntoView({ block: 'center' });
    }
  }

  clearFollow() {
    if (this.lastPlaying >= 0) this.spans[this.lastPlaying]?.classList.remove('playing');
    this.lastPlaying = -1;
  }
}

function isVisible(el, container) {
  const r = el.getBoundingClientRect(), c = container.getBoundingClientRect();
  return r.top >= c.top + 20 && r.bottom <= c.bottom - 20;
}
