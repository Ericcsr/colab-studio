'use strict';
/* Right panel: grade / LUT / clip properties / project settings. */
window.Inspector = (() => {
  const { S, el, op } = Studio;
  let body, title;
  let editing = null; // {clipId, grade, lut} pending slider edits

  const SLIDERS = [
    ['exposure', 'Exposure', 0.05], ['contrast', 'Contrast', 1], ['highlights', 'Highlights', 1], ['shadows', 'Shadows', 1],
    ['temperature', 'Temperature', 1], ['tint', 'Tint', 1], ['saturation', 'Saturation', 1], ['vibrance', 'Vibrance', 1],
    ['vignette', 'Vignette', 1],
  ];

  function init() {
    body = document.getElementById('inspector-body');
    title = document.getElementById('inspector-title');
  }

  const commitGrade = Studio.debounce(async () => {
    if (!editing) return;
    const e = editing;
    editing = null;
    await op('set_grade', { clipId: e.clipId, grade: e.grade }).catch(() => {});
  }, 180);

  function render() {
    if (!body) return;
    // Don't rebuild while the user is dragging a slider of this clip.
    if (editing && document.activeElement && document.activeElement.type === 'range' && body.contains(document.activeElement)) return;
    body.replaceChildren();
    if (!S.project) { title.textContent = 'Inspector'; return; }
    const f = Studio.findClip(S.selected);
    if (!f) return renderProject();
    if (f.kind === 'video') return renderVideo(f.clip, f.index);
    return renderAudio(f.clip, f.track);
  }

  function num(label, value, onChange, opts) {
    const i = el('input', { type: 'number', step: (opts && opts.step) || 0.01, value: (+value).toFixed((opts && opts.dp) != null ? opts.dp : 3), min: opts && opts.min, max: opts && opts.max });
    i.addEventListener('change', () => onChange(+i.value));
    return [el('span', {}, label), i];
  }

  function renderVideo(c, index) {
    const m = Studio.media(c.mediaId) || {};
    title.textContent = `Clip #${index + 1} · ${c.id}`;
    const g = { ...c.grade };

    const grade = el('div', { class: 'sec' }, el('h4', {}, 'Color',
      el('span', {},
        el('button', { title: 'Apply this grade + LUT to every clip', onclick: () => op('copy_grade', { fromClipId: c.id, toClipId: 'all' }) }, 'Apply to all'),
        ' ',
        el('button', { onclick: () => op('reset_grade', { clipId: c.id }) }, 'Reset'))));
    for (const [key, label, step] of SLIDERS) {
      const [lo, hi] = ColabGrade.RANGES[key];
      const val = el('span', { class: 'val' }, fmtVal(key, g[key]));
      const r = el('input', { type: 'range', min: lo, max: hi, step, value: g[key], title: 'Double-click to reset' });
      r.addEventListener('input', () => {
        g[key] = +r.value;
        val.textContent = fmtVal(key, g[key]);
        editing = { clipId: c.id, grade: { ...g } };
        Player.previewClip({ ...c, grade: { ...g } });
        commitGrade();
      });
      r.addEventListener('dblclick', () => { r.value = 0; r.dispatchEvent(new Event('input')); });
      grade.append(el('div', { class: 'row' }, el('label', {}, label), r, val));
    }

    const lutSel = el('select', { style: { width: '100%' } }, el('option', { value: '' }, 'None'),
      S.luts.map((l) => el('option', { value: l.ref, selected: c.lut.file === l.ref }, `${l.ref.startsWith('builtin:') ? '★ ' : ''}${l.name}`)));
    if (c.lut.file && !S.luts.some((l) => l.ref === c.lut.file)) lutSel.append(el('option', { value: c.lut.file, selected: true }, c.lut.file));
    lutSel.addEventListener('change', () => op('set_lut', { clipId: c.id, file: lutSel.value || null }));
    const iv = el('span', { class: 'val' }, `${Math.round(c.lut.intensity * 100)}%`);
    const ir = el('input', { type: 'range', min: 0, max: 1, step: 0.01, value: c.lut.intensity });
    ir.addEventListener('input', () => {
      iv.textContent = `${Math.round(ir.value * 100)}%`;
      Player.previewClip({ ...c, grade: { ...g }, lut: { ...c.lut, intensity: +ir.value } });
    });
    ir.addEventListener('change', () => op('set_lut', { clipId: c.id, intensity: +ir.value }));
    const lut = el('div', { class: 'sec' }, el('h4', {}, 'LUT', el('button', { onclick: () => App.importLut(c.id) }, 'Import .cube…')),
      el('div', { class: 'row wide' }, el('label', {}, 'File'), lutSel),
      el('div', { class: 'row' }, el('label', {}, 'Intensity'), ir, iv),
      el('div', { class: 'note' }, 'LUT is applied first (e.g. log → Rec.709), then the color adjustments above.'));

    const clip = el('div', { class: 'sec' }, el('h4', {}, 'Clip'),
      el('div', { class: 'kv' },
        el('span', {}, 'Source'), el('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: m.path }, m.name || m.path),
        el('span', {}, 'Format'), el('div', {}, `${m.width}×${m.height} · ${fpsLabel(m.fps)} · ${m.codec || ''}`),
        ...num('In (s)', c.in, (v) => op('trim_clip', { clipId: c.id, in: v })),
        ...num('Out (s)', c.out, (v) => op('trim_clip', { clipId: c.id, out: v })),
        el('span', {}, 'Duration'), el('div', {}, Studio.short(c.out - c.in)),
        ...num('Volume', c.volume, (v) => op('set_volume', { clipId: c.id, volume: v }), { step: 0.05, dp: 2, min: 0, max: 2 })),
      m.hasAudio ? null : el('div', { class: 'note' }, 'No audio in this clip.'),
      el('div', { class: 'btnrow' },
        el('button', { onclick: () => App.split() }, 'Split at playhead'),
        el('button', { onclick: () => op('remove_clip', { clipId: c.id }) }, 'Delete')));

    const fx = el('input', { type: 'text', value: c.customFilter, placeholder: 'e.g. hqdn3d=2:1:2:3  or  unsharp=5:5:0.6' });
    fx.addEventListener('change', () => op('set_custom_filter', { clipId: c.id, filter: fx.value }));
    const bake = el('button', { disabled: !c.customFilter, onclick: async () => {
      bake.disabled = true; bake.textContent = 'Baking…';
      try { await window.api.cli(['bake', c.id]); Studio.toast('Baked filter into new media'); } catch (e) { Studio.toast(e.message, 'error', 8000); }
      bake.textContent = 'Bake';
    } }, 'Bake');
    const custom = el('div', { class: 'sec' }, el('h4', {}, 'Custom ffmpeg filter'),
      fx,
      el('div', { class: 'btnrow' }, bake),
      el('div', { class: `note${c.customFilter ? ' warn' : ''}` }, c.customFilter
        ? 'Applied at export only. Bake renders it into a new media file so the preview matches.'
        : 'Advanced: any ffmpeg video filter chain (must not change duration). Agents can set this too.'));

    body.append(grade, lut, clip, custom);
  }

  function renderAudio(c, track) {
    const m = Studio.media(c.mediaId) || {};
    title.textContent = `Audio A${track + 1} · ${c.id}`;
    const trackSel = el('select', {}, [0, 1, 2].map((i) => el('option', { value: i, selected: i === track }, `A${i + 1}`)));
    trackSel.addEventListener('change', () => op('move_clip', { clipId: c.id, track: +trackSel.value }));
    body.append(el('div', { class: 'sec' }, el('h4', {}, 'Audio clip'),
      el('div', { class: 'kv' },
        el('span', {}, 'Source'), el('div', { title: m.path }, m.name || m.path),
        el('span', {}, 'Track'), trackSel,
        ...num('Start (s)', c.start, (v) => op('move_clip', { clipId: c.id, start: v })),
        ...num('In (s)', c.in, (v) => op('trim_clip', { clipId: c.id, in: v })),
        ...num('Out (s)', c.out, (v) => op('trim_clip', { clipId: c.id, out: v })),
        ...num('Volume', c.volume, (v) => op('set_volume', { clipId: c.id, volume: v }), { step: 0.05, dp: 2, min: 0, max: 2 })),
      el('div', { class: 'note' }, 'Preview plays volume up to 100%; export applies up to 200%.'),
      el('div', { class: 'btnrow' },
        el('button', { onclick: () => App.split() }, 'Split at playhead'),
        el('button', { onclick: () => op('remove_clip', { clipId: c.id }) }, 'Delete'))));
  }

  function renderProject() {
    const p = S.project;
    title.textContent = 'Project';
    const name = el('input', { type: 'text', value: p.name });
    name.addEventListener('change', () => op('set_settings', { name: name.value }));
    const fps = el('input', { type: 'text', value: p.settings.fps, style: { width: '110px' } });
    fps.addEventListener('change', () => op('set_settings', { fps: fps.value }));
    body.append(el('div', { class: 'sec' }, el('h4', {}, 'Project settings'),
      el('div', { class: 'kv' },
        el('span', {}, 'Name'), name,
        ...num('Width', p.settings.width, (v) => op('set_settings', { width: v }), { step: 2, dp: 0 }),
        ...num('Height', p.settings.height, (v) => op('set_settings', { height: v }), { step: 2, dp: 0 }),
        el('span', {}, 'FPS'), fps,
        el('span', {}, 'Duration'), el('div', {}, Studio.tc(Studio.duration())),
        el('span', {}, 'Folder'), el('a', { href: '#', onclick: (e) => { e.preventDefault(); window.api.reveal(S.dir); }, style: { color: 'var(--accent2)' } }, 'Reveal in Finder')),
      el('div', { class: 'note', style: { marginTop: '8px' } }, 'Settings follow the first imported video (resolution & fps are kept on export). Select a clip to grade it.')),
    el('div', { class: 'sec' }, el('h4', {}, 'Three-way editing'),
      el('div', { class: 'note' },
        'GUI edits, `colab` CLI commands run by you or an agent in the terminal, and direct edits to project.json / media/ / luts/ all land in the same project and show up here live. Undo covers all three.')));
  }

  function fmtVal(k, v) { return k === 'exposure' ? `${v >= 0 ? '+' : ''}${(+v).toFixed(2)}` : String(Math.round(v)); }
  function fpsLabel(f) { if (!f) return '—'; const [a, b] = String(f).split('/').map(Number); return `${(b ? a / b : a).toFixed(3).replace(/\.?0+$/, '')} fps`; }

  return { init, render, isEditing: () => !!editing };
})();
