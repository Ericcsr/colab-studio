'use strict';
/* App bootstrap: wires panels, IPC events from main (external edits), shortcuts. */
window.App = (() => {
  const { S, el, op, on, toast } = Studio;
  const $ = (id) => document.getElementById(id);
  let prevSnapshot = null;

  async function boot() {
    const video = el('video', { style: { position: 'fixed', left: 0, bottom: 0, width: '4px', height: '4px', opacity: 0.01, pointerEvents: 'none', zIndex: 0 } });
    document.body.append(video);
    Viewer.init($('gl'), video);
    Player.init(video);
    Timeline.init();
    Inspector.init();
    const info = await window.api.info();
    Terms.init(info.launchers);
    fillRecent(info.recent);

    document.addEventListener('click', (e) => {
      const b = e.target.closest('[data-action]');
      if (b && !b.disabled) action(b.dataset.action);
    });
    $('recent').addEventListener('change', async (e) => { if (e.target.value) await openDir(e.target.value); e.target.value = ''; });
    $('zoom').addEventListener('input', (e) => { S.zoom = +e.target.value; Timeline.render(); });
    $('bypass').addEventListener('change', (e) => { S.bypass = e.target.checked; $('badge-bypass').hidden = !S.bypass; Viewer.draw(); });
    document.addEventListener('keydown', onKey);
    document.addEventListener('keyup', (e) => { if (e.key === '\\' && !typing()) { S.bypass = $('bypass').checked; $('badge-bypass').hidden = !S.bypass; Viewer.draw(); } });

    // Drop files anywhere on the media bin
    const bin = $('bin');
    bin.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
    bin.addEventListener('drop', async (e) => {
      e.preventDefault();
      const paths = [...e.dataTransfer.files].map((f) => window.api.pathForFile(f)).filter(Boolean);
      if (paths.length) Studio.apply(await window.api.importPaths(paths).catch((x) => toast(x.message, 'error')), 'gui');
    });

    on('project', ({ source }) => renderAll(source));
    on('select', () => { Timeline.render(); Inspector.render(); });
    on('segment', updateStageHint);
    on('time', () => { $('timecode').textContent = Studio.tc(S.time); Timeline.renderPlayhead(); followPlayhead(); });
    on('playstate', () => { $('play-btn').textContent = $('fs-play').textContent = S.playing ? '❚❚' : '▶︎'; if (!S.playing) showFsUi(); });
    on('time', () => {
      if (!document.fullscreenElement) return;
      const d = Studio.duration();
      $('fs-time').textContent = Studio.tc(S.time);
      $('fs-dur').textContent = Studio.tc(d);
      if (!scrubbing) $('fs-scrub').value = d ? S.time / d : 0;
    });
    initFullscreen();

    window.api.onOpened((pl) => { S.selected = null; S.lutCache = {}; Studio.apply(pl, 'open'); renderLog(pl.log || [], true); Player.seek(0); });
    window.api.onChanged((pl) => {
      Studio.apply(pl, pl.source);
      toast([Studio.srcBadge(pl.source), ` ${pl.summary || 'updated project'}`], pl.source);
    });
    window.api.onError(({ message }) => toast(message, 'error', 8000));
    window.api.onLuts((luts) => { S.luts = luts; S.lutCache = {}; Inspector.render(); Viewer.setLook(null); Player.refresh(); });
    window.api.onLog((entries) => renderLog(entries, false));
    window.api.onProxy(({ mediaId, url }) => {
      S.urls[mediaId] = url; S.proxying.delete(mediaId);
      renderMedia(); updateStageHint(); Player.refresh();
    });
    window.api.onMenu((m) => action(m === 'terminal' ? 'term-toggle' : m));
    window.api.onExportProgress((f) => {
      const box = $('export-progress');
      box.hidden = false;
      box.style.setProperty('--p', `${Math.round(f * 100)}%`);
      box.querySelector('span').textContent = `${Math.round(f * 100)}%`;
    });
    window.api.onExportDone(({ out, error }) => {
      $('export-progress').hidden = true;
      if (error) toast(`Export failed: ${error.split('\n').slice(-3).join(' ')}`, 'error', 10000);
      else { toast(`Exported ${out}`, '', 6000); window.api.reveal(out); }
    });

    const cur = await window.api.current();
    if (cur) { Studio.apply(cur, 'open'); renderLog(cur.log || [], true); Player.seek(0); } else renderAll();
  }

  // ------------------------------------------------------------ full screen preview
  let scrubbing = false, fsTimer = 0;

  function initFullscreen() {
    const stage = $('stage');
    let clickTimer = 0;
    stage.addEventListener('dblclick', (e) => {
      if (e.target.closest('#fs-controls')) return;
      clearTimeout(clickTimer);
      toggleFullscreen();
    });
    stage.addEventListener('mousemove', showFsUi);
    stage.addEventListener('click', (e) => {
      if (!document.fullscreenElement || e.target.closest('#fs-controls') || e.detail > 1) return;
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => Player.toggle(), 250); // single click = play/pause (not part of a double-click)
    });
    document.addEventListener('fullscreenchange', () => {
      Viewer.resize();
      if (document.fullscreenElement) { Studio.emit('time'); showFsUi(); } else stage.classList.remove('ui');
    });
    const scrub = $('fs-scrub');
    scrub.addEventListener('input', () => { scrubbing = true; Player.seek(+scrub.value * Studio.duration()); });
    scrub.addEventListener('change', () => { scrubbing = false; scrub.blur(); });
  }

  function showFsUi() {
    const stage = $('stage');
    if (!document.fullscreenElement) return;
    stage.classList.add('ui');
    clearTimeout(fsTimer);
    fsTimer = setTimeout(() => { if (S.playing && !scrubbing) stage.classList.remove('ui'); }, 2200);
  }

  async function toggleFullscreen() {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (S.project && S.project.video.length) await $('stage').requestFullscreen();
    else toast('Add a clip to the timeline first', 'error');
  }

  function fillRecent(list) {
    const sel = $('recent');
    sel.replaceChildren(el('option', { value: '' }, 'Recent…'), ...(list || []).map((d) => el('option', { value: d }, d.split('/').pop())));
  }

  async function openDir(dir) {
    try { const pl = await window.api.openProject(dir); if (pl) fillRecent((await window.api.info()).recent); } catch (e) { toast(e.message, 'error'); }
  }

  /** Re-render everything; highlight what changed if the edit came from outside the GUI. */
  function renderAll(source) {
    const p = S.project;
    $('project-name').textContent = p ? `${p.name} — ${p.settings.width}×${p.settings.height} @ ${fpsNum(p.settings.fps)} fps · ${S.dir}` : 'No project';
    updateStageHint();
    $('duration').textContent = `/ ${Studio.tc(Studio.duration())}`;
    renderMedia();
    Timeline.render();
    Inspector.render();
    Viewer.resize();
    if (p) Player.refresh();
    if (source && source !== 'gui' && source !== 'open' && prevSnapshot) Timeline.flash(changedClips(prevSnapshot, p));
    prevSnapshot = p ? JSON.stringify(p) : null;
  }

  function updateStageHint() {
    const p = S.project, h = $('empty-hint');
    if (!p) { h.hidden = false; h.textContent = 'Open or create a project, then import media.'; return; }
    if (!p.video.length) { h.hidden = false; h.textContent = p.media.length ? 'Drag media from the bin onto V1 (or click +V).' : 'Import media, or drop files on the media bin.'; return; }
    const cur = Player.current();
    const waiting = cur ? S.proxying.has(cur.clip.mediaId) : p.video.some((c) => S.proxying.has(c.mediaId));
    h.hidden = !waiting;
    h.textContent = 'Building preview proxy… (export uses the original media)';
  }

  function changedClips(prevText, p) {
    let prev;
    try { prev = JSON.parse(prevText); } catch (_) { return []; }
    const map = new Map([...prev.video, ...prev.audio.flat()].map((c) => [c.id, JSON.stringify(c)]));
    return [...p.video, ...p.audio.flat()].filter((c) => map.get(c.id) !== JSON.stringify(c)).map((c) => c.id);
  }

  function fpsNum(f) { const [a, b] = String(f).split('/').map(Number); return +(b ? a / b : a).toFixed(3); }

  function renderMedia() {
    const list = $('media-list');
    list.replaceChildren();
    if (!S.project) return;
    for (const m of S.project.media) {
      const thumb = S.thumbs[m.id];
      const item = el('div', { class: 'media-item', draggable: 'true', title: m.path },
        el('div', { class: 'thumb', style: thumb ? { backgroundImage: `url("${thumb}")` } : {} }, thumb ? '' : (m.kind === 'audio' ? '♪' : '▶')),
        el('div', { class: 'meta' },
          el('div', { class: 'name' }, m.name || m.path),
          el('div', { class: 'sub' }, `${m.kind === 'video' ? `${m.width}×${m.height} · ` : ''}${Studio.short(m.duration)}${m.hasAudio ? ' · ♪' : ''} · ${m.id}`),
          S.proxying.has(m.id) ? el('div', { class: 'sub', style: { color: 'var(--accent)' } }, 'building preview…') : null),
        el('div', { class: 'acts' },
          m.kind === 'video' ? el('button', { title: 'Append to V1', onclick: async () => { const r = await op('add_clip', { mediaId: m.id }); S.selected = r.clipId; Studio.emit('select'); } }, '+V') : null,
          m.hasAudio ? el('button', { title: 'Add to first free audio track at playhead', onclick: () => addAudioAtPlayhead(m) }, '+A') : null,
          el('button', { title: 'Remove from project (also removes its clips)', onclick: () => confirm(`Remove ${m.name} and its clips from the project? (file is not deleted)`) && op('remove_media', { mediaId: m.id }) }, '✕')));
      item.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-colab-media', m.id); e.dataTransfer.effectAllowed = 'copy'; });
      list.append(item);
    }
    if (!S.project.media.length) list.append(el('div', { class: 'note', style: { padding: '10px' } }, 'Import media, drop files here, or render files into the project\'s media/ folder.'));
  }

  async function addAudioAtPlayhead(m) {
    const p = S.project;
    const dur = m.duration;
    let track = p.audio.findIndex((t) => !t.some((c) => S.time < c.start + c.out - c.in && S.time + dur > c.start));
    if (track < 0) track = 0;
    const r = await op('add_audio', { mediaId: m.id, track: track + 1, start: S.time });
    S.selected = r.clipId; Studio.emit('select');
  }

  function renderLog(entries, reset) {
    const box = $('activity');
    if (reset) box.replaceChildren();
    for (const e of entries) {
      const t = new Date(e.at);
      box.prepend(el('div', { class: 'log', title: e.summary },
        el('span', { class: 't' }, t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })),
        Studio.srcBadge(e.source), e.summary));
    }
    while (box.childElementCount > 300) box.lastChild.remove();
  }

  function followPlayhead() {
    if (!S.playing) return;
    const sc = $('tracks-scroll');
    const x = S.time * S.zoom;
    if (x > sc.scrollLeft + sc.clientWidth - 40 || x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 80);
  }

  // ------------------------------------------------------------ actions

  async function split() {
    const f = Studio.findClip(S.selected);
    let id = f && f.clip.id;
    if (!f || f.kind === 'video') {
      const seg = Studio.timeline().find((s) => S.time > s.start && S.time < s.end);
      if (!seg) return toast('Put the playhead inside a clip', 'error');
      if (!f || f.clip.id !== seg.clip.id) id = seg.clip.id;
    }
    const r = await op('split_clip', { clipId: id, time: S.time }).catch(() => null);
    if (r) { S.selected = r.clipId; Studio.emit('select'); }
  }

  async function importLut(clipId) {
    const r = await window.api.importLut().catch((e) => toast(e.message, 'error'));
    if (!r) return;
    S.luts = r.luts;
    if (clipId && r.refs[0]) await op('set_lut', { clipId, file: r.refs[0] });
    else Inspector.render();
  }

  async function action(a) {
    try {
      switch (a) {
        case 'new': { await window.api.newProject(); fillRecent((await window.api.info()).recent); break; }
        case 'open': await openDir(); break;
        case 'import': Studio.apply(await window.api.importMedia(), 'gui'); break;
        case 'import-lut': await importLut(S.selected && Studio.findClip(S.selected)?.kind === 'video' ? S.selected : null); break;
        case 'undo': Studio.apply(await window.api.undo(), 'gui'); break;
        case 'redo': Studio.apply(await window.api.redo(), 'gui'); break;
        case 'export': {
          if (!S.project || !S.project.video.length) return toast('Nothing to export yet', 'error');
          const bitrate = +$('bitrate').value || undefined;
          const r = await window.api.exportStart({ codec: $('codec').value, bitrate });
          if (r) { $('export-progress').hidden = false; toast(`Exporting to ${r.out}`); }
          break;
        }
        case 'cancel-export': await window.api.exportCancel(); break;
        case 'play': Player.toggle(); break;
        case 'fullscreen': await toggleFullscreen(); break;
        case 'start': Player.seek(0); break;
        case 'prev': Player.step(-1); break;
        case 'next': Player.step(1); break;
        case 'split': await split(); break;
        case 'delete': if (S.selected) { await op('remove_clip', { clipId: S.selected }); S.selected = null; Studio.emit('select'); } break;
        case 'term-shell': await Terms.open('Shell'); break;
        case 'term-toggle': Terms.toggle(); break;
        default: break;
      }
    } catch (e) { toast(e.message, 'error', 5000); }
  }

  function typing() {
    const a = document.activeElement;
    return Terms.hasFocus() || (a && (a.tagName === 'INPUT' && a.type !== 'range' && a.type !== 'checkbox') || (a && (a.tagName === 'TEXTAREA' || a.tagName === 'SELECT')));
  }

  function onKey(e) {
    if (typing()) return;
    const k = e.key;
    if (k === ' ') { e.preventDefault(); Player.toggle(); }
    else if (k === 'ArrowLeft') { e.preventDefault(); Player.step(e.shiftKey ? -10 : -1); }
    else if (k === 'ArrowRight') { e.preventDefault(); Player.step(e.shiftKey ? 10 : 1); }
    else if (k === 'Home') Player.seek(0);
    else if (k === 'End') Player.seek(Studio.duration());
    else if ((k === 's' || k === 'S') && !e.metaKey) split();
    else if ((k === 'Backspace' || k === 'Delete') && S.selected) action('delete');
    else if ((k === 'f' || k === 'F') && !e.metaKey) toggleFullscreen();
    else if (k === '\\') { S.bypass = !$('bypass').checked; $('badge-bypass').hidden = !S.bypass; Viewer.draw(); }
    else if (k === 'Escape') { S.selected = null; Studio.emit('select'); }
  }

  window.addEventListener('DOMContentLoaded', () => boot().catch((e) => { console.error(e); toast(e.message, 'error', 10000); }));
  return { split, importLut, action };
})();
