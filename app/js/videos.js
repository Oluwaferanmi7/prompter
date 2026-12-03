// Videos: the edits Claude made from your recordings, waiting for you.
//
// Claude (for now a Claude Code session on this computer; later Sapphire's own editor)
// writes an edit package into each take folder:
//   <take>/sapphire-edit/edit.json   the decisions: every stretch of the recording, kept or
//                                    removed, with the reason, plus the words and any
//                                    alternative takes it considered
//   <take>/sapphire-edit/proxy.mp4   the WHOLE recording, small, so anything can be put back
//   <take>/sapphire-edit/poster.jpg  the card picture
// Nothing here re-encodes. The player plays the proxy and skips what's removed, so every
// change (put back, remove, nudge an edge, swap a take, breathing room) is instant. Send /
// Approve writes <take>/sapphire-edit/review.json, which Claude reads to finish the edit.
// Format notes: claude-youtube-editor/tools/sapphire_edit_package.py.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const mmss = (s) => {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};
const secs = (s) => (s < 10 ? s.toFixed(1) : Math.round(s)) + ' s';

export const videosAvailable = () => 'showDirectoryPicker' in window;

// ------------------------------------------------------------------ the folder (remembered)
// The chosen folder's handle is kept in IndexedDB so it's one tap next time.
const HDB = 'sapphire-videos-folder';
function hdb(mode, fn) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(HDB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('h');
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const t = r.result.transaction('h', mode);
      const q = fn(t.objectStore('h'));
      t.oncomplete = () => resolve(q?.result);
      t.onerror = () => reject(t.error);
    };
  });
}
const savedFolder = () => hdb('readonly', (s) => s.get('dir')).catch(() => null);
const saveFolder = (h) => hdb('readwrite', (s) => s.put(h, 'dir')).catch(() => {});

async function readJson(dir, name) {
  try {
    return JSON.parse(await (await (await dir.getFileHandle(name)).getFile()).text());
  } catch {
    return null;
  }
}
async function writeJson(dir, name, data) {
  const f = await dir.getFileHandle(name, { create: true });
  const w = await f.createWritable();
  await w.write(JSON.stringify(data, null, 2));
  await w.close();
}

// A take folder holds sapphire-edit/; the chosen folder can be the take itself or hold takes.
async function findEdits(root) {
  const out = [];
  async function tryTake(dir, name) {
    let ed;
    try {
      ed = await dir.getDirectoryHandle('sapphire-edit');
    } catch {
      return false;
    }
    const edit = await readJson(ed, 'edit.json');
    if (!edit) return false;
    out.push({ name, dir: ed, edit, review: await readJson(ed, 'review.json') });
    return true;
  }
  if (await tryTake(root, root.name)) return out;
  for await (const [name, h] of root.entries()) if (h.kind === 'directory') await tryTake(h, name);
  out.sort((a, b) => String(b.edit.recorded || b.edit.made).localeCompare(String(a.edit.recorded || a.edit.made)));
  return out;
}

const STATUS = {
  editing: ['Claude is editing…', 'busy'],
  ready: ['Ready for you', 'ready'],
  changes: ['With Claude: your changes', 'busy'],
  approved: ['Approved', 'done'],
};
function statusOf(item) {
  const r = item.review;
  if (item.edit.status === 'editing') return STATUS.editing;
  // A review older than the edit has been answered: Claude re-cut it.
  if (r && r.edit === item.edit.made && (r.status === 'changes' || r.status === 'approved')) return STATUS[r.status];
  return STATUS.ready;
}

export function createVideos({ toast, onHome }) {
  const view = $('videos');
  view.innerHTML = `
    <header class="hub-top">
      <button class="back-btn" data-v="back"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg><span data-v-back>Home</span></button>
      <div class="hub-title" data-v-title>Videos</div>
      <button class="btn ghost small" data-v="folder">Folder…</button>
    </header>
    <div class="vid-list">
      <p class="muted hub-lede">When a recording ends, Claude cuts it and leaves the edit here. Watch it, put things back, take things out, then send it back or approve it. Nothing is re-rendered while you review, so every change is instant.</p>
      <div class="vid-grid" data-grid></div>
    </div>
    <div class="vr" hidden></div>`;
  const grid = view.querySelector('[data-grid]');
  const rv = view.querySelector('.vr');
  let folder = null;
  let items = [];
  let cur = null; // the open review: see openReview()

  // ---------------------------------------------------------------- list
  async function pickFolder() {
    try {
      folder = await window.showDirectoryPicker({ id: 'sapphire-videos', mode: 'readwrite', startIn: 'videos' });
    } catch {
      return;
    }
    await saveFolder(folder);
    loadList();
  }
  async function loadList() {
    if (!folder) folder = await savedFolder();
    if (!folder) {
      grid.innerHTML = `<div class="vid-empty"><p>Choose the folder your recordings go to (the Hub saves them in <b>Videos › Sapphire</b>).</p><button class="btn primary" data-v="folder">Choose folder</button></div>`;
      return;
    }
    let perm = await folder.queryPermission?.({ mode: 'readwrite' });
    if (perm !== 'granted') {
      grid.innerHTML = `<div class="vid-empty"><p>Sapphire needs your OK to open <b>${esc(folder.name)}</b> again.</p><button class="btn primary" data-v="allow">Open ${esc(folder.name)}</button></div>`;
      return;
    }
    grid.innerHTML = '<p class="muted">Looking for edits…</p>';
    items = await findEdits(folder).catch(() => []);
    if (!items.length) {
      grid.innerHTML = `<div class="vid-empty"><p>No edits in <b>${esc(folder.name)}</b> yet. When Claude finishes cutting a recording, it shows up here.</p><button class="btn ghost" data-v="folder">Choose another folder</button></div>`;
      return;
    }
    grid.replaceChildren();
    for (const it of items) {
      const e = it.edit;
      const [label, cls] = statusOf(it);
      const card = document.createElement('button');
      card.className = 'vid-card';
      card.innerHTML = `<div class="vid-thumb"><span class="vid-len"></span></div>
        <div class="vid-meta"><b></b><small class="muted"></small><span class="vid-status ${cls}">${label}</span></div>`;
      card.querySelector('b').textContent = e.title || it.name;
      card.querySelector('small').textContent = [e.show, e.recorded && new Date(e.recorded).toLocaleDateString([], { month: 'short', day: 'numeric' }), `cut from ${mmss(e.media?.duration)} recorded`].filter(Boolean).join(' · ');
      const kept = (e.segments || []).filter((s) => s.keep).reduce((a, s) => a + s.out - s.in, 0);
      card.querySelector('.vid-len').textContent = e.status === 'editing' ? '…' : mmss(kept);
      it.dir
        .getFileHandle('poster.jpg')
        .then((h) => h.getFile())
        .then((f) => (card.querySelector('.vid-thumb').style.backgroundImage = `url(${URL.createObjectURL(f)})`))
        .catch(() => {});
      card.onclick = () => (e.status === 'editing' ? toast(e.progress || 'Claude is still editing this one.') : openReview(it));
      grid.appendChild(card);
    }
  }

  view.addEventListener('click', async (e) => {
    const v = e.target.closest('[data-v]')?.dataset.v;
    if (v === 'back') return cur ? closeReview() : onHome?.();
    if (v === 'folder') return pickFolder();
    if (v === 'allow') {
      if ((await folder.requestPermission({ mode: 'readwrite' })) === 'granted') loadList();
    }
  });

  // ---------------------------------------------------------------- review
  // State the person changes; everything else comes from edit.json.
  //   keep[id]    a stretch put back or taken out
  //   edge[id]    {in, out} nudges (seconds) on a kept stretch's edges
  //   room        breathing room added at every join (seconds)
  //   alt[id]     which take of an alternative group
  //   aspect, x   framing: '16:9' or '9:16', and where the vertical crop sits (0–100)
  //   captions    on/off
  function freshState(e) {
    const alt = {};
    for (const g of e.alternates || []) alt[g.id] = g.chosen;
    return { keep: {}, edge: {}, room: 0, alt, aspect: e.framing?.aspect || 'source', x: e.framing?.x ?? 50, captions: false };
  }
  function fromReview(e, r) {
    const s = freshState(e);
    if (!r || r.edit !== e.made) return s;
    return { ...s, keep: r.keep || {}, edge: r.edges || {}, room: r.room || 0, alt: { ...s.alt, ...(r.alternates || {}) }, aspect: r.framing?.aspect || s.aspect, x: r.framing?.x ?? s.x, captions: !!r.captions };
  }

  // Is a stretch in the video? An alternative take overrides Claude's call; the person's
  // own put-back/take-out overrides both.
  function isKept(s) {
    const { edit, st } = cur;
    if (s.id in st.keep) return st.keep[s.id];
    for (const g of edit.alternates || []) {
      const chosen = g.options.find((o) => o.id === st.alt[g.id]);
      if (chosen?.keep.includes(s.id)) return true;
      if (g.options.some((o) => o.keep.includes(s.id))) return false;
    }
    return !!s.keep;
  }
  // The stretches of the recording that play, in order, with edge nudges and breathing room.
  function playRanges() {
    const segs = cur.edit.segments;
    const out = [];
    segs.forEach((s, i) => {
      if (!isKept(s)) return;
      const ed = cur.st.edge[s.id] || {};
      let a = s.in + (ed.in || 0);
      let b = s.out + (ed.out || 0);
      const prev = segs[i - 1];
      const next = segs[i + 1];
      if (prev && !isKept(prev)) a = Math.max(prev.in + (prev.out - prev.in) / 2, a - cur.st.room);
      if (next && !isKept(next)) b = Math.min(next.out - (next.out - next.in) / 2, b + cur.st.room);
      a = Math.max(0, a);
      b = Math.min(cur.edit.media.duration, b);
      if (b - a < 0.05) return;
      const last = out[out.length - 1];
      if (last && a <= last[1] + 0.02) last[1] = Math.max(last[1], b);
      else out.push([a, b]);
    });
    return out;
  }
  const editLen = () => cur.R.reduce((a, r) => a + r[1] - r[0], 0);
  function editTime(t) {
    let acc = 0;
    for (const [a, b] of cur.R) {
      if (t < a) return acc;
      if (t < b) return acc + t - a;
      acc += b - a;
    }
    return acc;
  }

  function changeCount() {
    const { st, edit } = cur;
    const base = freshState(edit);
    let n = Object.keys(st.keep).length + Object.keys(st.edge).length;
    if (st.room) n++;
    for (const k in st.alt) if (st.alt[k] !== base.alt[k]) n++;
    if (st.aspect !== base.aspect) n++;
    if (st.captions) n++;
    return n;
  }

  function openReview(it) {
    const e = it.edit;
    cur = { it, edit: e, st: fromReview(e, it.review), R: [], orig: false, sel: null };
    // Unsent changes from last time come back (a sent review wins: it's newer).
    if (!(it.review && it.review.edit === e.made)) {
      try {
        const d = JSON.parse(localStorage.getItem('sapphire-video-draft:' + e.id) || 'null');
        if (d) cur.st = { ...cur.st, ...d };
      } catch {}
    }
    view.querySelector('[data-v-title]').textContent = e.title || it.name;
    view.querySelector('[data-v-back]').textContent = 'Videos';
    view.querySelector('[data-v=folder]').hidden = true;
    view.querySelector('.vid-list').hidden = true;
    rv.hidden = false;
    rv.innerHTML = `
      <div class="vr-main">
        <div class="vr-stage"><div class="vr-frame"><video playsinline preload="auto"></video><div class="vr-cap" hidden></div></div></div>
        <div class="vr-transport">
          <button class="vr-play" data-r="play" aria-label="Play">▶</button>
          <span class="vr-time"><b data-r-t>0:00</b> / <span data-r-len>0:00</span></span>
          <button class="btn ghost small" data-r="prev">‹ Join</button><button class="btn ghost small" data-r="next">Join ›</button>
          <label class="vr-orig"><input type="checkbox" data-r="orig"> Play everything, removed parts too</label>
        </div>
        <div class="vr-strip" data-r="strip"><div class="vr-head"></div></div>
        <div class="vr-legend muted small"><span class="lg keep"></span> In the video <span class="lg cut"></span> Removed · whole recording <span data-r-all></span></div>
      </div>
      <aside class="vr-side">
        <div class="vr-tabs"><button data-tab="words" class="on">Transcript</button><button data-tab="tweaks">Tweaks</button><button data-tab="notes">Claude's notes<span class="vr-badge" data-r-nb></span></button></div>
        <div class="vr-pane" data-pane="words"></div>
        <div class="vr-pane" data-pane="tweaks" hidden></div>
        <div class="vr-pane" data-pane="notes" hidden></div>
      </aside>
      <footer class="vr-foot">
        <span class="muted small" data-r-changes></span>
        <button class="btn ghost small" data-r="undo">Undo all</button>
        <button class="btn ghost" data-r="send">Send changes to Claude</button>
        <button class="btn primary" data-r="approve">Approve</button>
      </footer>`;
    cur.video = rv.querySelector('video');
    it.dir
      .getFileHandle(e.media.file)
      .then((h) => h.getFile())
      .then((f) => {
        cur.url = URL.createObjectURL(f);
        cur.video.src = cur.url;
      })
      .catch(() => toast(`Can't find ${e.media.file} next to the edit.`));
    cur.video.addEventListener('loadedmetadata', () => seekEdit(0));
    buildWords();
    buildTweaks();
    buildNotes();
    refresh();
    watch();
  }
  function closeReview() {
    if (!cur) return;
    cur.video.pause();
    cur.dead = true;
    if (cur.url) URL.revokeObjectURL(cur.url);
    cur = null;
    rv.hidden = true;
    rv.innerHTML = '';
    view.querySelector('.vid-list').hidden = false;
    view.querySelector('[data-v-title]').textContent = 'Videos';
    view.querySelector('[data-v-back]').textContent = 'Home';
    view.querySelector('[data-v=folder]').hidden = false;
    loadList();
  }

  // Everything that depends on what's kept.
  function refresh() {
    cur.R = playRanges();
    const len = editLen();
    rv.querySelector('[data-r-len]').textContent = mmss(len);
    rv.querySelector('[data-r-all]').textContent = mmss(cur.edit.media.duration);
    const n = changeCount();
    rv.querySelector('[data-r-changes]').textContent = n ? `${n} change${n > 1 ? 's' : ''} · ${mmss(len)} long` : `Claude's cut · ${mmss(len)} long`;
    rv.querySelector('[data-r=undo]').hidden = !n;
    // The strip: the whole recording, kept stretches gold.
    const strip = rv.querySelector('[data-r=strip]');
    strip.querySelectorAll('.vr-seg').forEach((x) => x.remove());
    const D = cur.edit.media.duration;
    for (const [a, b] of cur.R) {
      const d = document.createElement('div');
      d.className = 'vr-seg';
      d.style.left = (a / D) * 100 + '%';
      d.style.width = ((b - a) / D) * 100 + '%';
      strip.prepend(d);
    }
    // Transcript blocks follow.
    for (const blk of rv.querySelectorAll('.vt-seg')) {
      const s = cur.edit.segments.find((x) => x.id === blk.dataset.id);
      const kept = isKept(s);
      blk.classList.toggle('keep', kept);
      blk.classList.toggle('cut', !kept);
      blk.classList.toggle('changed', kept !== !!s.keep || s.id in cur.st.edge);
      blk.querySelector('[data-a=toggle]').textContent = kept ? 'Take out' : 'Put back';
    }
    // Framing: the chosen shape, cropped from the recording; the slider moves the crop.
    const fr = rv.querySelector('.vr-frame');
    const src = (cur.edit.media.w || 16) / (cur.edit.media.h || 9);
    const want = cur.st.aspect === 'source' ? src : cur.st.aspect === '9:16' ? 9 / 16 : cur.st.aspect === '1:1' ? 1 : 16 / 9;
    fr.style.aspectRatio = String(want);
    fr.classList.toggle('wide', want > 1.2);
    cur.video.style.objectPosition = want < src ? `${cur.st.x}% 50%` : `50% ${cur.st.x}%`;
    rv.querySelector('.vr-cap').hidden = !cur.st.captions;
    buildCaptions();
    saveDraft();
  }

  // ---------------------------------------------------------------- playback
  function seekEdit(et) {
    let acc = 0;
    for (const [a, b] of cur.R) {
      if (et < acc + (b - a)) return (cur.video.currentTime = a + (et - acc));
      acc += b - a;
    }
    cur.video.currentTime = cur.R.length ? cur.R[cur.R.length - 1][1] - 0.05 : 0;
  }
  // Skip what's removed, frame by frame where the browser allows it.
  function watch() {
    const v = cur.video;
    const me = cur;
    const step = (t) => {
      if (me.dead) return;
      if (!me.orig && !v.paused && me.R.length) {
        const fd = 1 / (me.edit.media.fps || 30);
        const i = me.R.findIndex((r) => t < r[1] - fd * 0.5);
        if (i < 0) {
          v.pause();
          seekEdit(0);
        } else if (t < me.R[i][0] - fd * 0.5) v.currentTime = me.R[i][0];
        else if (t >= me.R[i][1] - fd * 1.5 && me.R[i + 1]) v.currentTime = me.R[i + 1][0];
      }
      paint(t);
    };
    if (v.requestVideoFrameCallback) {
      const loop = (_, md) => {
        step(md.mediaTime);
        if (!me.dead) v.requestVideoFrameCallback(loop);
      };
      v.requestVideoFrameCallback(loop);
    }
    const tick = () => {
      if (me.dead) return;
      if (!v.requestVideoFrameCallback || v.paused) step(v.currentTime);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    v.addEventListener('play', () => (rv.querySelector('[data-r=play]').textContent = '❚❚'));
    v.addEventListener('pause', () => (rv.querySelector('[data-r=play]').textContent = '▶'));
  }
  let lastWord = null;
  function paint(t) {
    const D = cur.edit.media.duration;
    rv.querySelector('.vr-head').style.left = (t / D) * 100 + '%';
    rv.querySelector('[data-r-t]').textContent = cur.orig ? mmss(t) + ' (recording)' : mmss(editTime(t));
    // The word being said.
    const ws = cur.wordEls;
    let lo = 0;
    let hi = ws.length - 1;
    let hit = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const w = ws[mid];
      if (t < w.s) hi = mid - 1;
      else if (t > w.e) lo = mid + 1;
      else {
        hit = w.el;
        break;
      }
    }
    if (hit !== lastWord) {
      lastWord?.classList.remove('now');
      hit?.classList.add('now');
      lastWord = hit;
      if (hit && !cur.video.paused && cur.follow !== false) hit.scrollIntoView({ block: 'nearest' });
    }
    if (cur.st.captions) {
      const c = cur.caps.find((c) => t >= c.s && t < c.e);
      const box = rv.querySelector('.vr-cap');
      const txt = c ? c.text : '';
      if (box.textContent !== txt) box.textContent = txt;
      box.style.visibility = txt ? '' : 'hidden';
    }
  }
  // Caption cards from the kept words: up to 5 words, broken at pauses and sentence ends.
  function buildCaptions() {
    const R = cur.R;
    const kept = (w) => R.some(([a, b]) => w[0] >= a - 0.02 && w[1] <= b + 0.02);
    cur.caps = [];
    let card = null;
    for (const w of cur.edit.words || []) {
      if (!kept(w)) {
        card = null;
        continue;
      }
      if (!card || card.n >= 5 || w[0] - card.e > 0.6) {
        card = { s: w[0], e: w[1], text: w[2], n: 1 };
        cur.caps.push(card);
      } else {
        card.e = w[1];
        card.text += ' ' + w[2];
        card.n++;
      }
      if (/[.?!]$/.test(w[2])) card = null;
    }
  }

  // ---------------------------------------------------------------- transcript
  function buildWords() {
    const pane = rv.querySelector('[data-pane=words]');
    const words = cur.edit.words || [];
    cur.wordEls = [];
    pane.innerHTML = '<p class="muted small vt-lede">Struck-through parts are what Claude took out, with the reason. Tap a word to jump there.</p>';
    for (const s of cur.edit.segments) {
      const blk = document.createElement('div');
      blk.className = 'vt-seg';
      blk.dataset.id = s.id;
      const ws = words.filter((w) => (w[0] + w[1]) / 2 >= s.in && (w[0] + w[1]) / 2 < s.out);
      const len = s.out - s.in;
      blk.innerHTML = `
        <div class="vt-head"><span class="vt-kind"></span><span class="vt-title"></span><span class="vt-len muted small">${secs(len)} · ${mmss(s.in)}</span></div>
        <div class="vt-why muted small"></div>
        <p class="vt-text"></p>
        <div class="vt-acts">
          <button class="btn ghost small" data-a="hear">▶ Hear it</button>
          <button class="btn ghost small" data-a="toggle"></button>
          <span class="vt-edges"><span class="muted small">Start</span><button data-a="in-">◂</button><button data-a="in+">▸</button><span class="muted small">End</span><button data-a="out-">◂</button><button data-a="out+">▸</button></span>
        </div>`;
      blk.querySelector('.vt-kind').textContent = s.keep ? '' : s.kind || 'removed';
      blk.querySelector('.vt-title').textContent = s.title || (s.keep ? '' : 'Removed');
      blk.querySelector('.vt-why').textContent = s.why ? `Why: ${s.why}` : '';
      const p = blk.querySelector('.vt-text');
      if (!ws.length) p.innerHTML = '<span class="muted small">(no speech)</span>';
      for (const w of ws) {
        const el = document.createElement('span');
        el.textContent = w[2] + ' ';
        el.dataset.t = w[0];
        p.appendChild(el);
        cur.wordEls.push({ s: w[0], e: w[1], el });
      }
      // Long removed stretches start folded.
      if (!s.keep && ws.length > 40) blk.classList.add('folded');
      pane.appendChild(blk);
    }
    cur.wordEls.sort((a, b) => a.s - b.s);
    pane.addEventListener('click', (ev) => {
      const blk = ev.target.closest('.vt-seg');
      if (!blk) return;
      const s = cur.edit.segments.find((x) => x.id === blk.dataset.id);
      const a = ev.target.closest('[data-a]')?.dataset.a;
      if (a === 'toggle') {
        const now = !isKept(s);
        if (now === !!s.keep && !altOwns(s)) delete cur.st.keep[s.id];
        else cur.st.keep[s.id] = now;
        refresh();
      } else if (a === 'hear') {
        // A removed stretch plays on its own; a kept one plays from its start in the edit.
        if (isKept(s)) {
          cur.orig = false;
          rv.querySelector('[data-r=orig]').checked = false;
          cur.video.currentTime = s.in;
        } else {
          cur.orig = true;
          rv.querySelector('[data-r=orig]').checked = true;
          cur.video.currentTime = s.in;
        }
        cur.video.play();
      } else if (a && (a.startsWith('in') || a.startsWith('out'))) {
        const k = a.startsWith('in') ? 'in' : 'out';
        const d = a.endsWith('+') ? 0.05 : -0.05;
        const ed = (cur.st.edge[s.id] ||= { in: 0, out: 0 });
        ed[k] = Math.round((ed[k] + d) * 100) / 100;
        if (!ed.in && !ed.out) delete cur.st.edge[s.id];
        refresh();
        hearJoin(k === 'in' ? s.in + (ed.in || 0) : s.out + (ed?.out || 0), k);
      } else if (ev.target.dataset.t) {
        cur.video.currentTime = +ev.target.dataset.t;
      } else if (blk.classList.contains('folded')) blk.classList.remove('folded');
    });
    pane.addEventListener('wheel', () => (cur.follow = false), { passive: true });
    cur.video?.addEventListener?.('play', () => (cur.follow = true));
  }
  // Does an alternative-take group decide this stretch? (Then "undo" means back to the group.)
  const altOwns = (s) => (cur.edit.alternates || []).some((g) => g.options.some((o) => o.keep.includes(s.id)));
  // After nudging an edge: play two seconds either side of that join, as the edit plays it.
  function hearJoin(t, k) {
    cur.orig = false;
    rv.querySelector('[data-r=orig]').checked = false;
    const et = editTime(k === 'in' ? t + 0.001 : t - 0.001);
    seekEdit(Math.max(0, et - 2));
    cur.video.play();
    const stopAt = Math.min(editLen(), et + 2);
    const me = cur;
    const iv = setInterval(() => {
      if (me.dead || me.video.paused) return clearInterval(iv);
      if (editTime(me.video.currentTime) >= stopAt) {
        me.video.pause();
        clearInterval(iv);
      }
    }, 50);
  }

  // ---------------------------------------------------------------- tweaks
  function buildTweaks() {
    const pane = rv.querySelector('[data-pane=tweaks]');
    const alts = cur.edit.alternates || [];
    pane.innerHTML = `
      <section class="tw">
        <h4>Breathing room at the cuts</h4>
        <p class="muted small">If the cuts feel sharp, give every join a little more air. Claude's cut is "As cut".</p>
        <div class="seg-ctl" data-tw="room">${[
          [0, 'As cut'],
          [0.1, '+0.1 s'],
          [0.2, '+0.2 s'],
          [0.3, '+0.3 s'],
        ]
          .map(([v, l]) => `<button data-v="${v}">${l}</button>`)
          .join('')}</div>
      </section>
      ${alts
        .map(
          (g) => `<section class="tw" data-alt="${esc(g.id)}">
        <h4>${esc(g.title)}</h4>
        ${g.options
          .map(
            (o) => `<label class="tw-opt"><input type="radio" name="alt-${esc(g.id)}" value="${esc(o.id)}">
          <span><b>${esc(o.label)}</b>${o.id === g.chosen ? ' <span class="tw-pick">Claude\'s pick</span>' : ''}<small class="muted">${esc(o.note || '')}</small></span>
          <button class="btn ghost small" data-hear="${esc(o.keep[0])}">▶</button></label>`
          )
          .join('')}
      </section>`
        )
        .join('')}
      <section class="tw">
        <h4>Framing</h4>
        <div class="seg-ctl" data-tw="aspect"><button data-v="source">As recorded</button>${['9:16', '1:1', '16:9']
          .filter((a) => Math.abs(a.split(':').reduce((p, q) => p / q) - (cur.edit.media.w || 16) / (cur.edit.media.h || 9)) > 0.05)
          .map((a) => `<button data-v="${a}">${{ '9:16': 'Vertical 9:16', '1:1': 'Square', '16:9': 'Landscape 16:9' }[a]}</button>`)
          .join('')}</div>
        <label class="tw-x" hidden><span class="muted small">Move the frame</span><input type="range" min="0" max="100" data-tw="x"></label>
      </section>
      <section class="tw">
        <h4>Captions</h4>
        <div class="seg-ctl" data-tw="captions"><button data-v="0">Off</button><button data-v="1">On</button></div>
        <p class="muted small">A preview of the words on screen. The finished style comes from your brand.</p>
      </section>
      <section class="tw soon">
        <h4>Coming</h4>
        <p class="muted small">Change a B-roll shot (Claude keeps its runner-up picks ready) · swap a graphic · punch-ins.</p>
      </section>`;
    const sync = () => {
      for (const c of pane.querySelectorAll('[data-tw]')) {
        const k = c.dataset.tw;
        if (k === 'x') c.value = cur.st.x;
        else for (const b of c.querySelectorAll('button')) b.classList.toggle('on', String(k === 'captions' ? +cur.st.captions : cur.st[k]) === b.dataset.v);
      }
      pane.querySelector('.tw-x').hidden = cur.st.aspect === 'source';
      for (const g of alts) for (const r of pane.querySelectorAll(`[name="alt-${g.id}"]`)) r.checked = r.value === cur.st.alt[g.id];
    };
    pane.addEventListener('click', (ev) => {
      const hear = ev.target.closest('[data-hear]');
      if (hear) {
        ev.preventDefault();
        const s = cur.edit.segments.find((x) => x.id === hear.dataset.hear);
        cur.orig = true;
        rv.querySelector('[data-r=orig]').checked = true;
        cur.video.currentTime = s.in;
        return cur.video.play();
      }
      const b = ev.target.closest('.seg-ctl button');
      if (!b) return;
      const k = b.parentNode.dataset.tw;
      if (k === 'room') cur.st.room = +b.dataset.v;
      else if (k === 'aspect') cur.st.aspect = b.dataset.v;
      else if (k === 'captions') cur.st.captions = b.dataset.v === '1';
      sync();
      refresh();
    });
    pane.addEventListener('change', (ev) => {
      const sec = ev.target.closest('[data-alt]');
      if (!sec) return;
      cur.st.alt[sec.dataset.alt] = ev.target.value;
      // A take swap replaces any put-back/take-out on that group's stretches.
      const g = alts.find((x) => x.id === sec.dataset.alt);
      for (const o of g.options) for (const id of o.keep) delete cur.st.keep[id];
      refresh();
      seekEdit(0);
    });
    pane.addEventListener('input', (ev) => {
      if (ev.target.dataset.tw !== 'x') return;
      cur.st.x = +ev.target.value;
      refresh();
    });
    sync();
  }

  // ---------------------------------------------------------------- notes
  function buildNotes() {
    const notes = cur.edit.notes || [];
    rv.querySelector('[data-r-nb]').textContent = notes.length || '';
    rv.querySelector('[data-pane=notes]').innerHTML =
      `<p class="muted small vt-lede">What Claude wasn't sure about, and calls it made that you might want to see.</p>` +
      (notes.length
        ? notes.map((n) => `<div class="vn ${esc(n.level || 'info')}"><b>${esc(n.title || '')}</b><p>${esc(n.text)}</p>${n.at != null ? `<button class="btn ghost small" data-at="${n.at}">▶ ${mmss(n.at)}</button>` : ''}</div>`).join('')
        : '<p class="muted">Nothing flagged.</p>');
    rv.querySelector('[data-pane=notes]').onclick = (ev) => {
      const b = ev.target.closest('[data-at]');
      if (!b) return;
      cur.orig = true;
      rv.querySelector('[data-r=orig]').checked = true;
      cur.video.currentTime = +b.dataset.at;
      cur.video.play();
    };
  }

  // ---------------------------------------------------------------- saving
  function reviewData(status, note) {
    const { st, edit } = cur;
    return {
      format: 'sapphire-review/1',
      edit: edit.made,
      status,
      at: new Date().toISOString(),
      note: note || '',
      keep: st.keep,
      edges: st.edge,
      room: st.room,
      alternates: st.alt,
      framing: { aspect: st.aspect, x: st.x },
      captions: st.captions,
      // What the person ended up with, so Claude needn't recompute it.
      plays: cur.R.map(([a, b]) => [Math.round(a * 1000) / 1000, Math.round(b * 1000) / 1000]),
      length: Math.round(editLen() * 100) / 100,
    };
  }
  const draftKey = () => 'sapphire-video-draft:' + cur.edit.id;
  function saveDraft() {
    try {
      localStorage.setItem(draftKey(), JSON.stringify(cur.st));
    } catch {}
  }
  async function finish(status) {
    localStorage.removeItem(draftKey());
    let note = '';
    if (status === 'changes') {
      note = await askNote();
      if (note === null) return;
    }
    const data = reviewData(status, note);
    try {
      await writeJson(cur.it.dir, 'review.json', data);
      cur.it.review = data;
      toast(status === 'approved' ? 'Approved. Claude builds the final from these choices.' : 'Sent. Claude picks it up from here.');
      closeReview();
    } catch {
      toast("Couldn't write to the folder. Choose it again from Folder….");
    }
  }
  function askNote() {
    return new Promise((resolve) => {
      const m = document.createElement('div');
      m.className = 'modal';
      m.innerHTML = `<div class="modal-card"><div class="a-title">Anything else for Claude?</div>
        <p class="muted small">Your changes go with it. Add anything you can't do with the buttons, e.g. "the B-roll at 0:40 feels off".</p>
        <textarea rows="4" class="vr-note" placeholder="Optional"></textarea>
        <div class="row-btns"><button class="btn ghost" data-n="x">Cancel</button><button class="btn primary" data-n="ok">Send</button></div></div>`;
      m.onclick = (e) => {
        const n = e.target.closest('[data-n]')?.dataset.n;
        if (!n && e.target !== m) return;
        m.remove();
        resolve(n === 'ok' ? m.querySelector('textarea').value.trim() : null);
      };
      view.appendChild(m);
      m.querySelector('textarea').focus();
    });
  }

  rv.addEventListener('click', (ev) => {
    const r = ev.target.closest('[data-r]')?.dataset.r;
    const tab = ev.target.closest('[data-tab]')?.dataset.tab;
    if (tab) {
      for (const b of rv.querySelectorAll('[data-tab]')) b.classList.toggle('on', b.dataset.tab === tab);
      for (const p of rv.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== tab;
      return;
    }
    if (!r || !cur) return;
    const v = cur.video;
    if (r === 'play') v.paused ? v.play() : v.pause();
    else if (r === 'prev' || r === 'next') {
      // Jump to the previous/next join, two seconds before it.
      const et = editTime(v.currentTime);
      let acc = 0;
      const joins = cur.R.slice(0, -1).map(([a, b]) => (acc += b - a));
      const j = r === 'next' ? joins.find((x) => x > et + 2.1) : [...joins].reverse().find((x) => x < et - 0.5);
      if (j != null) {
        cur.orig = false;
        rv.querySelector('[data-r=orig]').checked = false;
        seekEdit(Math.max(0, j - 2));
        v.play();
      }
    } else if (r === 'strip') {
      const box = ev.currentTarget.querySelector('[data-r=strip]').getBoundingClientRect();
      v.currentTime = ((ev.clientX - box.left) / box.width) * cur.edit.media.duration;
    } else if (r === 'undo') {
      if (!confirm('Undo all your changes and go back to Claude’s cut?')) return;
      cur.st = freshState(cur.edit);
      buildTweaks();
      refresh();
    } else if (r === 'send') finish('changes');
    else if (r === 'approve') finish('approved');
  });
  rv.addEventListener('change', (ev) => {
    if (ev.target.dataset.r === 'orig') cur.orig = ev.target.checked;
  });
  document.addEventListener('keydown', (e) => {
    if (!cur || view.hidden || e.target.matches?.('input, textarea')) return;
    if (e.key === ' ') {
      e.preventDefault();
      cur.video.paused ? cur.video.play() : cur.video.pause();
    }
  });

  return {
    // Test bench only: review a folder handle without the system folder picker.
    useFolder(h) {
      folder = h;
      loadList();
    },
    enter() {
      view.hidden = false;
      if (!cur) loadList();
    },
    leave() {
      if (cur) cur.video.pause();
      view.hidden = true;
    },
  };
}
