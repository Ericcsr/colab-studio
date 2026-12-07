'use strict';
/* Shared renderer state, event bus and helpers. */
window.Studio = (() => {
  const listeners = {};
  const S = {
    dir: null, project: null, urls: {}, thumbs: {}, luts: [],
    selected: null,      // clip id
    time: 0, playing: false, zoom: 40, bypass: false,
    proxying: new Set(), // media ids whose preview proxy is being built
    lutCache: {},        // ref -> parsed cube (or {error})
    localEdits: 0,       // in-flight GUI edits (to avoid flicker)
  };

  function on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); }
  function emit(ev, v) { (listeners[ev] || []).forEach((fn) => { try { fn(v); } catch (e) { console.error(e); } }); }

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(e.dataset, v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
    return e;
  }

  function fps() {
    const f = S.project && S.project.settings.fps;
    if (!f) return 30;
    const [a, b] = String(f).split('/').map(Number);
    return b ? a / b : a;
  }

  function tc(t) {
    t = Math.max(0, t || 0);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
    const cs = Math.floor((t - Math.floor(t)) * 100);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(h)}:${p(m)}:${p(s)}.${p(cs)}`;
  }

  function short(t) { return `${(+t).toFixed(2)}s`; }

  function toast(msg, kind, ms) {
    const t = el('div', { class: `toast ${kind || ''}` }, msg);
    document.getElementById('toasts').append(t);
    setTimeout(() => t.remove(), ms || 3200);
  }

  function srcBadge(source) {
    const known = ['gui', 'cli', 'agent-direct', 'auto-import'];
    const label = { gui: 'GUI', cli: 'CLI', 'agent-direct': 'AGENT', 'auto-import': 'AUTO' }[source] || source;
    return el('span', { class: `src ${known.includes(source) ? source : 'other'}` }, label);
  }

  /** Video clips with timeline positions. */
  function timeline() {
    const p = S.project;
    if (!p) return [];
    let t = 0;
    return p.video.map((c, index) => { const d = Math.max(0, c.out - c.in); const r = { clip: c, index, start: t, end: t + d }; t += d; return r; });
  }
  function duration() { const tl = timeline(); return tl.length ? tl[tl.length - 1].end : 0; }
  function media(id) { return S.project && S.project.media.find((m) => m.id === id); }
  function findClip(id) {
    const p = S.project;
    if (!p || !id) return null;
    const i = p.video.findIndex((c) => c.id === id);
    if (i >= 0) return { kind: 'video', index: i, clip: p.video[i] };
    for (let t = 0; t < p.audio.length; t++) {
      const j = p.audio[t].findIndex((c) => c.id === id);
      if (j >= 0) return { kind: 'audio', track: t, index: j, clip: p.audio[t][j] };
    }
    return null;
  }

  /** Run a GUI edit through the shared op layer. Returns the result; state is refreshed. */
  async function op(name, args) {
    S.localEdits++;
    try {
      const r = await window.api.op(name, args);
      apply(r, 'gui');
      return r.result;
    } catch (e) {
      toast(e.message, 'error', 5000);
      throw e;
    } finally { S.localEdits--; }
  }

  function apply(payload, source) {
    if (!payload) return;
    S.dir = payload.dir;
    S.project = payload.project;
    S.urls = payload.urls || S.urls;
    S.thumbs = payload.thumbs || S.thumbs;
    if (payload.proxying) S.proxying = new Set(payload.proxying);
    if (payload.luts) S.luts = payload.luts;
    if (S.selected && !findClip(S.selected)) S.selected = null;
    emit('project', { source });
  }

  async function getLut(ref) {
    if (!ref) return null;
    if (S.lutCache[ref]) return S.lutCache[ref];
    try {
      const text = await window.api.readLut(ref);
      S.lutCache[ref] = ColabGrade.parseCube(text);
    } catch (e) { S.lutCache[ref] = { error: e.message }; }
    return S.lutCache[ref];
  }

  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

  return { S, on, emit, el, fps, tc, short, toast, srcBadge, timeline, duration, media, findClip, op, apply, getLut, debounce };
})();
