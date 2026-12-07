'use strict';
/*
 * Timeline: V1 (magnetic, reorder by drag) + A1–A3 (free placement).
 * Drag body = move, drag edges = trim, click ruler = seek, drop media from bin.
 * Edits are previewed locally during the drag and committed on release.
 */
window.Timeline = (() => {
  const { S, el, op } = Studio;
  let scroller, tracksEl, ruler, playhead, marker, vTrack, aTracks;
  let drag = null;
  const LEFT_PAD = 0;

  const x2t = (x) => Math.max(0, (x - LEFT_PAD) / S.zoom);
  const t2x = (t) => LEFT_PAD + t * S.zoom;

  function init() {
    scroller = document.getElementById('tracks-scroll');
    tracksEl = document.getElementById('tracks');
    ruler = document.getElementById('ruler');
    playhead = document.getElementById('playhead');
    marker = document.getElementById('drop-marker');
    vTrack = tracksEl.querySelector('.track.v');
    aTracks = [...tracksEl.querySelectorAll('.track.a')];

    ruler.addEventListener('pointerdown', (e) => {
      const seekAt = (ev) => Player.seek(x2t(ev.clientX - tracksEl.getBoundingClientRect().left));
      seekAt(e);
      const mv = (ev) => seekAt(ev);
      const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
    });
    for (const t of [vTrack, ...aTracks]) {
      t.addEventListener('pointerdown', (e) => {
        if (e.target === t) { S.selected = null; Studio.emit('select'); Player.seek(x2t(e.clientX - tracksEl.getBoundingClientRect().left)); }
      });
      t.addEventListener('dragover', onDragOver);
      t.addEventListener('dragleave', () => { t.classList.remove('drop-ok'); marker.hidden = true; });
      t.addEventListener('drop', onDrop);
    }
    scroller.addEventListener('wheel', (e) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      const z = document.getElementById('zoom');
      z.value = Math.max(+z.min, Math.min(+z.max, S.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      z.dispatchEvent(new Event('input'));
    }, { passive: false });
  }

  // ------------------------------------------------------------ render

  function render() {
    const p = S.project;
    const total = Studio.duration();
    const audioEnd = p ? Math.max(0, ...p.audio.flat().map((c) => c.start + c.out - c.in)) : 0;
    const width = Math.max(scroller.clientWidth, t2x(Math.max(total, audioEnd) + 10));
    tracksEl.style.width = `${width}px`;
    renderRuler(width);
    vTrack.replaceChildren();
    aTracks.forEach((t) => t.replaceChildren());
    if (!p) return;
    for (const seg of Studio.timeline()) vTrack.append(clipEl(seg.clip, 'v', seg.start));
    p.audio.forEach((track, i) => track.forEach((c) => aTracks[i].append(clipEl(c, 'a', c.start))));
    renderPlayhead();
  }

  function renderRuler(width) {
    ruler.replaceChildren();
    const steps = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const major = steps.find((s) => s * S.zoom >= 70) || 600;
    const minor = major / 5;
    for (let t = 0; t2x(t) < width; t += minor) {
      const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      const tick = el('div', { class: `tick${isMajor ? '' : ' minor'}`, style: { left: `${t2x(t)}px` } });
      if (isMajor) tick.textContent = fmtRuler(t, major);
      ruler.append(tick);
    }
  }
  function fmtRuler(t, step) {
    const m = Math.floor(t / 60), s = t - m * 60;
    return step < 1 ? `${m}:${s.toFixed(1).padStart(4, '0')}` : `${m}:${String(Math.round(s)).padStart(2, '0')}`;
  }

  function renderPlayhead() { playhead.style.left = `${t2x(S.time)}px`; }

  function clipEl(c, kind, start) {
    const m = Studio.media(c.mediaId) || {};
    const d = c.out - c.in;
    const tags = [];
    if (kind === 'v') {
      if (!ColabGrade.isIdentityGrade(c.grade) || c.grade.vignette) tags.push(el('b', {}, 'GRADE'));
      if (c.lut && c.lut.file) tags.push(el('b', {}, 'LUT'));
      if (c.customFilter) tags.push(el('b', { title: 'Custom ffmpeg filter (export only until baked)' }, 'FX'));
      if (c.volume !== 1) tags.push(el('b', {}, `${Math.round(c.volume * 100)}%`));
    } else if (c.volume !== 1) tags.push(el('b', {}, `${Math.round(c.volume * 100)}%`));
    const e = el('div', {
      class: `clip ${kind}${S.selected === c.id ? ' selected' : ''}`,
      dataset: { id: c.id },
      title: `${m.name || m.path}\nsource ${c.in.toFixed(2)}–${c.out.toFixed(2)}s (${d.toFixed(2)}s)`,
      style: { left: `${t2x(start)}px`, width: `${Math.max(4, d * S.zoom)}px`, backgroundImage: kind === 'v' && S.thumbs[c.mediaId] ? `url("${S.thumbs[c.mediaId]}")` : null },
    },
    el('div', { class: 'h l', dataset: { edge: 'l' } }),
    el('div', { class: 'label' }, m.name || m.path || c.mediaId),
    el('div', { class: 'tags' }, tags),
    el('div', { class: 'h r', dataset: { edge: 'r' } }));
    e.addEventListener('pointerdown', (ev) => startDrag(ev, c, kind));
    return e;
  }

  function flash(ids) {
    for (const id of ids) {
      const e = tracksEl.querySelector(`.clip[data-id="${id}"]`);
      if (e) { e.classList.remove('flash'); void e.offsetWidth; e.classList.add('flash'); }
    }
  }

  // ------------------------------------------------------------ drag

  function startDrag(ev, c, kind) {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    S.selected = c.id; Studio.emit('select');
    const edge = ev.target.dataset.edge || null;
    const m = Studio.media(c.mediaId);
    drag = {
      id: c.id, kind, edge, x0: ev.clientX, y0: ev.clientY, moved: false,
      orig: { ...c }, max: m ? m.duration : Infinity,
      track: kind === 'a' ? S.project.audio.findIndex((t) => t.includes(c)) : -1,
    };
    const mv = (e) => onMove(e);
    const up = (e) => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); onUp(e); };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  }

  function liveClip() { const f = Studio.findClip(drag.id); return f && f.clip; }

  function onMove(e) {
    if (!drag) return;
    const dx = e.clientX - drag.x0;
    if (!drag.moved && Math.abs(dx) < 3 && Math.abs(e.clientY - drag.y0) < 3) return;
    drag.moved = true;
    const dt = dx / S.zoom;
    const c = liveClip();
    if (!c) return;
    const o = drag.orig;
    const minLen = 2 / Studio.fps();
    if (drag.edge === 'l') {
      const nin = Math.max(0, Math.min(o.out - minLen, o.in + dt));
      c.in = nin;
      if (drag.kind === 'a') c.start = Math.max(0, o.start + (nin - o.in));
    } else if (drag.edge === 'r') {
      c.out = Math.min(drag.max, Math.max(o.in + minLen, o.out + dt));
    } else if (drag.kind === 'a') {
      c.start = Math.max(0, snap(o.start + dt, c.id));
      const row = trackAt(e.clientY);
      drag.toTrack = row != null ? row : drag.track;
      aTracks.forEach((t, i) => t.classList.toggle('drop-ok', i === drag.toTrack && i !== drag.track));
    } else {
      // reorder within V1
      const idx = dropIndex(e.clientX, drag.id);
      drag.toIndex = idx;
      showMarker(idx);
      const node = tracksEl.querySelector(`.clip[data-id="${drag.id}"]`);
      if (node) { node.classList.add('dragging'); node.style.transform = `translate(${dx}px, 0)`; }
      return;
    }
    render();
    if (drag.edge) {
      // show the frame at the edited edge
      const seg = Studio.timeline().find((s) => s.clip.id === drag.id);
      if (seg && drag.kind === 'v') Player.seek(drag.edge === 'l' ? seg.start : seg.end - 1 / Studio.fps());
    }
  }

  async function onUp() {
    const d = drag; drag = null;
    marker.hidden = true;
    aTracks.forEach((t) => t.classList.remove('drop-ok'));
    if (!d || !d.moved) { render(); return; }
    const c = liveClip();
    try {
      if (d.edge) await op('trim_clip', { clipId: d.id, in: c.in, out: c.out, ...(d.kind === 'a' ? { start: c.start } : {}) });
      else if (d.kind === 'a') await op('move_clip', { clipId: d.id, start: c.start, track: d.toTrack != null ? d.toTrack : d.track });
      else if (d.toIndex != null) {
        const from = S.project.video.findIndex((x) => x.id === d.id);
        const to = d.toIndex > from ? d.toIndex - 1 : d.toIndex;
        if (to !== from) await op('move_clip', { clipId: d.id, index: to }); else render();
      }
    } catch (_) {
      // restore on failure
      const r = await window.api.current(); Studio.apply(r, 'gui');
    }
  }

  function snap(t, selfId) {
    const pts = [0, S.time, Studio.duration(), ...Studio.timeline().flatMap((s) => [s.start, s.end])];
    S.project.audio.flat().forEach((c) => { if (c.id !== selfId) pts.push(c.start, c.start + c.out - c.in); });
    const tol = 8 / S.zoom;
    let best = t, bd = tol;
    for (const p of pts) if (Math.abs(p - t) < bd) { best = p; bd = Math.abs(p - t); }
    return best;
  }

  function trackAt(y) {
    for (let i = 0; i < aTracks.length; i++) {
      const r = aTracks[i].getBoundingClientRect();
      if (y >= r.top && y < r.bottom) return i;
    }
    return null;
  }

  /** Insertion index on V1 for a pointer x (ignores clip being dragged for midpoint calc). */
  function dropIndex(clientX, ignoreId) {
    const t = x2t(clientX - tracksEl.getBoundingClientRect().left);
    const tl = Studio.timeline();
    for (const s of tl) { if (s.clip.id === ignoreId) continue; if (t < (s.start + s.end) / 2) return s.index; }
    return tl.length;
  }

  function showMarker(idx) {
    const tl = Studio.timeline();
    const t = idx < tl.length ? tl[idx].start : Studio.duration();
    const r = vTrack.getBoundingClientRect(), base = tracksEl.getBoundingClientRect();
    Object.assign(marker.style, { left: `${t2x(t) - 1}px`, top: `${r.top - base.top}px`, height: `${r.height}px` });
    marker.hidden = false;
  }

  // ------------------------------------------------------------ drop from bin / Finder

  function onDragOver(e) {
    const types = e.dataTransfer.types;
    if (!types.includes('application/x-colab-media') && !types.includes('Files')) return;
    e.preventDefault();
    e.currentTarget.classList.add('drop-ok');
    if (e.currentTarget === vTrack) showMarker(dropIndex(e.clientX)); else marker.hidden = true;
  }

  async function onDrop(e) {
    e.preventDefault();
    const t = e.currentTarget;
    t.classList.remove('drop-ok'); marker.hidden = true;
    let ids = [];
    const mid = e.dataTransfer.getData('application/x-colab-media');
    if (mid) ids = [mid];
    else if (e.dataTransfer.files.length) {
      const paths = [...e.dataTransfer.files].map((f) => window.api.pathForFile(f)).filter(Boolean);
      const before = new Set(S.project.media.map((m) => m.id));
      Studio.apply(await window.api.importPaths(paths), 'gui');
      ids = S.project.media.filter((m) => !before.has(m.id)).map((m) => m.id);
      if (!ids.length) ids = S.project.media.filter((m) => paths.some((p) => m.path === p || p.endsWith('/' + m.path))).map((m) => m.id);
    }
    const x = e.clientX - tracksEl.getBoundingClientRect().left;
    for (const id of ids) {
      const m = Studio.media(id);
      if (!m) continue;
      if (t === vTrack) {
        if (m.kind !== 'video') { Studio.toast('Audio files go on A1–A3', 'error'); continue; }
        const r = await op('add_clip', { mediaId: id, index: dropIndex(e.clientX) });
        S.selected = r.clipId;
      } else {
        if (!m.hasAudio) { Studio.toast('That media has no audio', 'error'); continue; }
        const r = await op('add_audio', { mediaId: id, track: +t.dataset.track + 1, start: snap(x2t(x)) });
        S.selected = r.clipId;
      }
    }
    Studio.emit('select');
  }

  return { init, render, renderPlayhead, flash, isDragging: () => !!drag };
})();
