'use strict';
/*
 * Project model + edit operations. This is the single source of truth for
 * "colab-studio functions": the GUI (via the Electron main process) and the
 * `colab` CLI both call `commit()` with the same op names, so every edit path
 * produces the same project.json.
 *
 * Project folder layout (<name>.colab/):
 *   project.json      the edit (human/agent readable, safe to hand-edit)
 *   CLAUDE.md / AGENTS.md   instructions for coding agents
 *   media/            drop new media here -> auto-imported by the GUI
 *   luts/             project .cube LUTs (listed in the GUI)
 *   exports/          rendered outputs
 *   .colab/           history snapshots, cache, lock, activity log
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const G = require('./grade');

const SCHEMA = 'colab-studio/1';
const APP_ROOT = path.resolve(__dirname, '..', '..');
const BUILTIN_LUT_DIR = path.join(APP_ROOT, 'luts');
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.mts', '.mxf']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg', '.aiff', '.aif', '.opus']);
const AUDIO_TRACKS = 3;
const MAX_HISTORY = 200;

// ---------------------------------------------------------------- paths

function projectFile(dir) { return path.join(dir, 'project.json'); }
function internalDir(dir, ...p) { return path.join(dir, '.colab', ...p); }

/** Locate a project dir from an explicit path, $COLAB_PROJECT, or by walking up from cwd. */
function findProject(explicit) {
  const tryDir = (d) => (d && fs.existsSync(projectFile(d)) ? path.resolve(d) : null);
  if (explicit) {
    const d = explicit.endsWith('project.json') ? path.dirname(explicit) : explicit;
    const r = tryDir(d);
    if (!r) throw new Error(`No project.json in ${d}`);
    return r;
  }
  if (process.env.COLAB_PROJECT) {
    const r = tryDir(process.env.COLAB_PROJECT);
    if (r) return r;
  }
  let d = process.cwd();
  for (;;) {
    const r = tryDir(d);
    if (r) return r;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  throw new Error('No colab project found. Pass --project <dir>, set COLAB_PROJECT, or cd into a .colab folder.');
}

function resolveMediaPath(dir, p) { return path.isAbsolute(p) ? p : path.join(dir, p); }

function storeMediaPath(dir, abs) {
  const rel = path.relative(dir, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : abs;
}

function resolveLutPath(dir, ref) {
  if (!ref) return null;
  if (ref.startsWith('builtin:')) return path.join(BUILTIN_LUT_DIR, ref.slice(8));
  return path.isAbsolute(ref) ? ref : path.join(dir, ref);
}

function listLuts(dir) {
  const list = [];
  const scan = (d, prefix) => {
    if (!fs.existsSync(d)) return;
    for (const f of fs.readdirSync(d).sort()) {
      if (f.toLowerCase().endsWith('.cube')) list.push({ ref: prefix(f), name: f.replace(/\.cube$/i, '') });
    }
  };
  scan(BUILTIN_LUT_DIR, (f) => `builtin:${f}`);
  if (dir) scan(path.join(dir, 'luts'), (f) => `luts/${f}`);
  return list;
}

// ---------------------------------------------------------------- probe

function parseRate(r) {
  if (!r || r === '0/0') return 0;
  const [a, b] = String(r).split('/').map(Number);
  return b ? a / b : a;
}

function probe(absPath) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', absPath], { encoding: 'utf8', maxBuffer: 16 << 20 });
  const j = JSON.parse(out);
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic) && s.codec_name !== 'mjpeg');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  const duration = parseFloat((j.format && j.format.duration) || (v && v.duration) || (a && a.duration) || 0);
  if (!v && !a) throw new Error(`No audio/video streams in ${absPath}`);
  return {
    kind: v ? 'video' : 'audio',
    duration: +duration.toFixed(4),
    width: v ? v.width : 0,
    height: v ? v.height : 0,
    fps: v ? v.avg_frame_rate || v.r_frame_rate : null,
    codec: v ? v.codec_name : a.codec_name,
    pixFmt: v ? v.pix_fmt : null,
    hasAudio: !!a,
  };
}

// ---------------------------------------------------------------- model

function newId(prefix) { return prefix + crypto.randomBytes(3).toString('hex'); }

function emptyProject(name, settings) {
  return {
    schema: SCHEMA,
    name: name || 'Untitled',
    settings: { width: 1920, height: 1080, fps: '30', ...(settings || {}) },
    media: [],
    video: [],
    audio: Array.from({ length: AUDIO_TRACKS }, () => []),
    meta: { rev: 0, lastWriter: null },
  };
}

/** Fill defaults and repair shape so hand-edited files keep working. Throws on unrecoverable input. */
function normalize(p) {
  if (!p || typeof p !== 'object') throw new Error('project.json must be an object');
  const out = emptyProject(p.name, p.settings);
  out.settings.width = Math.max(16, Math.round(+out.settings.width || 1920));
  out.settings.height = Math.max(16, Math.round(+out.settings.height || 1080));
  out.settings.fps = String(out.settings.fps || '30');
  out.media = (Array.isArray(p.media) ? p.media : []).filter((m) => m && m.id && m.path).map((m) => ({
    kind: 'video', duration: 0, width: 0, height: 0, fps: null, hasAudio: false, ...m,
  }));
  const ids = new Set(out.media.map((m) => m.id));
  const clip = (c) => ({
    ...c,
    in: Math.max(0, +c.in || 0),
    out: Math.max(0, +c.out || 0),
    volume: c.volume == null ? 1 : Math.max(0, Math.min(2, +c.volume)),
  });
  out.video = (Array.isArray(p.video) ? p.video : []).filter((c) => c && ids.has(c.mediaId)).map((c) => {
    const v = clip(c);
    v.id = v.id || newId('c');
    v.grade = G.normalizeGrade(c.grade);
    v.lut = { file: (c.lut && c.lut.file) || null, intensity: c.lut && c.lut.intensity != null ? Math.max(0, Math.min(1, +c.lut.intensity)) : 1 };
    v.customFilter = typeof c.customFilter === 'string' ? c.customFilter : '';
    return v;
  });
  const tracks = Array.isArray(p.audio) ? p.audio : [];
  out.audio = Array.from({ length: AUDIO_TRACKS }, (_, i) => (Array.isArray(tracks[i]) ? tracks[i] : [])
    .filter((c) => c && ids.has(c.mediaId)).map((c) => ({ ...clip(c), id: c.id || newId('a'), start: Math.max(0, +c.start || 0) })));
  out.meta = { rev: (p.meta && +p.meta.rev) || 0, lastWriter: (p.meta && p.meta.lastWriter) || null };
  for (const k of Object.keys(p)) if (!(k in out)) out[k] = p[k]; // keep unknown top-level keys (agent notes etc.)
  return out;
}

function getMedia(p, id) {
  const m = p.media.find((x) => x.id === id);
  if (!m) throw new Error(`Unknown media id ${id}`);
  return m;
}

function clipDuration(c) { return Math.max(0, c.out - c.in); }

/** Video clips with timeline start/end (video track is magnetic: clips play back-to-back). */
function videoTimeline(p) {
  let t = 0;
  return p.video.map((c, index) => {
    const d = clipDuration(c);
    const r = { clip: c, index, start: t, end: t + d };
    t += d;
    return r;
  });
}

function totalDuration(p) {
  const v = p.video.reduce((s, c) => s + clipDuration(c), 0);
  return v;
}

function findClip(p, id) {
  const i = p.video.findIndex((c) => c.id === id);
  if (i >= 0) return { kind: 'video', track: -1, index: i, clip: p.video[i] };
  for (let t = 0; t < p.audio.length; t++) {
    const j = p.audio[t].findIndex((c) => c.id === id);
    if (j >= 0) return { kind: 'audio', track: t, index: j, clip: p.audio[t][j] };
  }
  throw new Error(`Unknown clip id ${id}`);
}

/** Resolve a clip selector: a clip id, a 1-based index ("#2"), or "all". */
function selectVideoClips(p, sel) {
  if (sel === 'all' || sel === '*') return p.video;
  if (/^#\d+$/.test(sel)) {
    const c = p.video[parseInt(sel.slice(1), 10) - 1];
    if (!c) throw new Error(`No video clip ${sel}`);
    return [c];
  }
  return [findClip(p, sel).clip];
}

function num(v, name) {
  const n = +v;
  if (!isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}

function clampInOut(c, m) {
  const max = m.duration || Infinity;
  c.in = Math.max(0, Math.min(c.in, max));
  c.out = Math.max(c.in + 0.04, Math.min(c.out, max));
}

// ---------------------------------------------------------------- operations
// Every op: (project, args, ctx) -> optional result. ctx = { dir }.
// Keep this list in sync with the docs in AGENTS template + README.

const OPS = {
  import_media(p, a, ctx) {
    const abs = path.resolve(ctx.dir, a.path);
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`);
    const stored = storeMediaPath(ctx.dir, abs);
    const existing = p.media.find((m) => resolveMediaPath(ctx.dir, m.path) === abs);
    if (existing) return { mediaId: existing.id, existing: true };
    const info = a.info || probe(abs);
    const m = { id: newId('m'), path: stored, name: path.basename(abs), ...info };
    p.media.push(m);
    if (p.media.length === 1 && m.kind === 'video' && !a.keepSettings) {
      p.settings.width = m.width; p.settings.height = m.height; p.settings.fps = m.fps || p.settings.fps;
    }
    return { mediaId: m.id };
  },

  remove_media(p, a) {
    p.media = p.media.filter((m) => m.id !== a.mediaId);
    p.video = p.video.filter((c) => c.mediaId !== a.mediaId);
    p.audio = p.audio.map((t) => t.filter((c) => c.mediaId !== a.mediaId));
  },

  relink_media(p, a, ctx) {
    const m = getMedia(p, a.mediaId);
    const abs = path.resolve(ctx.dir, a.path);
    Object.assign(m, probe(abs), { path: storeMediaPath(ctx.dir, abs), name: path.basename(abs) });
  },

  add_clip(p, a) {
    const m = getMedia(p, a.mediaId);
    if (m.kind !== 'video') throw new Error('add_clip needs video media; use add_audio for audio');
    const c = {
      id: newId('c'), mediaId: m.id,
      in: a.in != null ? num(a.in, 'in') : 0,
      out: a.out != null ? num(a.out, 'out') : m.duration,
      volume: a.volume != null ? num(a.volume, 'volume') : 1,
      grade: G.normalizeGrade(a.grade), lut: { file: null, intensity: 1 }, customFilter: '',
    };
    clampInOut(c, m);
    const at = a.index == null ? p.video.length : Math.max(0, Math.min(p.video.length, a.index | 0));
    p.video.splice(at, 0, c);
    return { clipId: c.id, index: at };
  },

  trim_clip(p, a) {
    const f = findClip(p, a.clipId);
    const m = getMedia(p, f.clip.mediaId);
    if (a.in != null) f.clip.in = num(a.in, 'in');
    if (a.out != null) f.clip.out = num(a.out, 'out');
    if (a.start != null && f.kind === 'audio') f.clip.start = Math.max(0, num(a.start, 'start'));
    clampInOut(f.clip, m);
  },

  move_clip(p, a) {
    const f = findClip(p, a.clipId);
    if (f.kind === 'video') {
      const [c] = p.video.splice(f.index, 1);
      const to = Math.max(0, Math.min(p.video.length, a.index | 0));
      p.video.splice(to, 0, c);
    } else {
      const [c] = p.audio[f.track].splice(f.index, 1);
      const track = a.track != null ? Math.max(0, Math.min(AUDIO_TRACKS - 1, a.track | 0)) : f.track;
      if (a.start != null) c.start = Math.max(0, num(a.start, 'start'));
      p.audio[track].push(c);
      p.audio[track].sort((x, y) => x.start - y.start);
    }
  },

  remove_clip(p, a) {
    const f = findClip(p, a.clipId);
    if (f.kind === 'video') p.video.splice(f.index, 1);
    else p.audio[f.track].splice(f.index, 1);
  },

  /** Split at a timeline time (a.time) or a clip-local source time (a.sourceTime). */
  split_clip(p, a) {
    const f = findClip(p, a.clipId);
    const c = f.clip;
    let src;
    if (a.sourceTime != null) src = num(a.sourceTime, 'sourceTime');
    else {
      const start = f.kind === 'video' ? videoTimeline(p)[f.index].start : c.start;
      src = c.in + (num(a.time, 'time') - start);
    }
    if (src <= c.in + 0.04 || src >= c.out - 0.04) throw new Error('Split point must be inside the clip');
    const b = JSON.parse(JSON.stringify(c));
    b.id = newId(f.kind === 'video' ? 'c' : 'a');
    b.in = src;
    c.out = src;
    if (f.kind === 'video') p.video.splice(f.index + 1, 0, b);
    else { b.start = c.start + (src - c.in); p.audio[f.track].splice(f.index + 1, 0, b); }
    return { clipId: b.id };
  },

  set_grade(p, a) {
    for (const c of selectVideoClips(p, a.clipId)) {
      c.grade = G.normalizeGrade(a.replace ? a.grade : { ...c.grade, ...a.grade });
    }
  },

  reset_grade(p, a) {
    for (const c of selectVideoClips(p, a.clipId)) { c.grade = G.normalizeGrade({}); c.lut = { file: null, intensity: 1 }; }
  },

  copy_grade(p, a) {
    const src = findClip(p, a.fromClipId).clip;
    for (const c of selectVideoClips(p, a.toClipId)) {
      if (c === src) continue;
      c.grade = { ...src.grade }; c.lut = { ...src.lut };
    }
  },

  set_lut(p, a, ctx) {
    if (a.file) {
      const abs = resolveLutPath(ctx.dir, a.file);
      if (!fs.existsSync(abs)) throw new Error(`LUT not found: ${abs}`);
      G.parseCube(fs.readFileSync(abs, 'utf8')); // validate
    }
    for (const c of selectVideoClips(p, a.clipId)) {
      if (a.file !== undefined) c.lut.file = a.file || null;
      if (a.intensity != null) c.lut.intensity = Math.max(0, Math.min(1, num(a.intensity, 'intensity')));
    }
  },

  set_custom_filter(p, a) {
    for (const c of selectVideoClips(p, a.clipId)) c.customFilter = String(a.filter || '');
  },

  set_volume(p, a) {
    findClip(p, a.clipId).clip.volume = Math.max(0, Math.min(2, num(a.volume, 'volume')));
  },

  add_audio(p, a) {
    const m = getMedia(p, a.mediaId);
    if (!m.hasAudio) throw new Error('Media has no audio stream');
    const track = (a.track == null ? 1 : a.track | 0) - 1;
    if (track < 0 || track >= AUDIO_TRACKS) throw new Error(`track must be 1..${AUDIO_TRACKS}`);
    const c = {
      id: newId('a'), mediaId: m.id,
      start: a.start != null ? Math.max(0, num(a.start, 'start')) : 0,
      in: a.in != null ? num(a.in, 'in') : 0,
      out: a.out != null ? num(a.out, 'out') : m.duration,
      volume: a.volume != null ? num(a.volume, 'volume') : 1,
    };
    clampInOut(c, m);
    p.audio[track].push(c);
    p.audio[track].sort((x, y) => x.start - y.start);
    return { clipId: c.id };
  },

  set_settings(p, a) {
    if (a.width) p.settings.width = Math.round(num(a.width, 'width'));
    if (a.height) p.settings.height = Math.round(num(a.height, 'height'));
    if (a.fps) p.settings.fps = String(a.fps);
    if (a.name) p.name = String(a.name);
  },

  /** Replace the whole document (used by GUI for bulk edits; validated by normalize). */
  replace_project(p, a) {
    const n = normalize(a.project);
    for (const k of Object.keys(p)) delete p[k];
    Object.assign(p, n);
  },
};

// ---------------------------------------------------------------- storage

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function withLock(dir, fn) {
  const lock = internalDir(dir, 'lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + 5000;
  let fd;
  for (;;) {
    try { fd = fs.openSync(lock, 'wx'); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 10000) fs.unlinkSync(lock); } catch (_) { /* gone */ }
      if (Date.now() > deadline) throw new Error('Project is locked by another writer');
      sleepSync(25);
    }
  }
  try { return fn(); } finally { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch (_) { /* ignore */ } }
}

function readRaw(dir) { return fs.readFileSync(projectFile(dir), 'utf8'); }

function load(dir) { return normalize(JSON.parse(readRaw(dir))); }

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function serialize(p) { return JSON.stringify(p, null, 2) + '\n'; }

function readStack(dir) {
  try { return JSON.parse(fs.readFileSync(internalDir(dir, 'history', 'stack.json'), 'utf8')); } catch (_) { return { undo: [], redo: [] }; }
}
function writeStack(dir, s) {
  s.undo = s.undo.slice(-MAX_HISTORY);
  writeAtomic(internalDir(dir, 'history', 'stack.json'), JSON.stringify(s));
}
function saveSnapshot(dir, text) {
  const id = `${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  fs.mkdirSync(internalDir(dir, 'history'), { recursive: true });
  fs.writeFileSync(internalDir(dir, 'history', `${id}.json`), text);
  return id;
}
function pruneSnapshots(dir, stack) {
  const keep = new Set([...stack.undo, ...stack.redo].map((id) => `${id}.json`));
  for (const f of fs.readdirSync(internalDir(dir, 'history'))) {
    if (f !== 'stack.json' && f.endsWith('.json') && !keep.has(f)) fs.unlinkSync(internalDir(dir, 'history', f));
  }
}

function appendLog(dir, entry) {
  fs.mkdirSync(internalDir(dir), { recursive: true });
  fs.appendFileSync(internalDir(dir, 'activity.jsonl'), JSON.stringify(entry) + '\n');
}

function readLog(dir, n) {
  try {
    const lines = fs.readFileSync(internalDir(dir, 'activity.jsonl'), 'utf8').trim().split('\n');
    return lines.slice(-(n || 50)).map((l) => JSON.parse(l));
  } catch (_) { return []; }
}

function writeProject(dir, p, source, op, summary) {
  p.meta = p.meta || {};
  p.meta.rev = (p.meta.rev || 0) + 1;
  p.meta.lastWriter = { source, op, at: new Date().toISOString(), nonce: crypto.randomBytes(4).toString('hex') };
  writeAtomic(projectFile(dir), serialize(p));
  appendLog(dir, { at: p.meta.lastWriter.at, source, op, summary: summary || op, rev: p.meta.rev });
  return p;
}

/**
 * Apply one op atomically: lock, reload latest from disk (so edits from other
 * sources are never clobbered), snapshot for undo, mutate, write.
 * source: 'gui' | 'cli' | 'agent-direct' (or any label).
 */
function commit(dir, source, op, args) {
  const fn = OPS[op];
  if (!fn) throw new Error(`Unknown op "${op}". Known: ${Object.keys(OPS).join(', ')}`);
  return withLock(dir, () => {
    const before = readRaw(dir);
    const p = normalize(JSON.parse(before));
    const result = fn(p, args || {}, { dir }) || {};
    const stack = readStack(dir);
    stack.undo.push(saveSnapshot(dir, before));
    stack.redo = [];
    writeStack(dir, stack);
    pruneSnapshots(dir, stack);
    writeProject(dir, p, source, op, describe(op, args));
    return { project: p, result };
  });
}

/** Record an externally made change (agent edited project.json directly) so it can be undone. */
function recordExternal(dir, previousText) {
  return withLock(dir, () => {
    const stack = readStack(dir);
    stack.undo.push(saveSnapshot(dir, previousText));
    stack.redo = [];
    writeStack(dir, stack);
    pruneSnapshots(dir, stack);
  });
}

function undoRedo(dir, source, which) {
  return withLock(dir, () => {
    const stack = readStack(dir);
    const from = which === 'undo' ? stack.undo : stack.redo;
    const to = which === 'undo' ? stack.redo : stack.undo;
    const id = from.pop();
    if (!id) throw new Error(`Nothing to ${which}`);
    const current = readRaw(dir);
    const target = normalize(JSON.parse(fs.readFileSync(internalDir(dir, 'history', `${id}.json`), 'utf8')));
    to.push(saveSnapshot(dir, current));
    writeStack(dir, stack);
    pruneSnapshots(dir, stack);
    const cur = JSON.parse(current);
    target.meta.rev = (cur.meta && cur.meta.rev) || target.meta.rev;
    return { project: writeProject(dir, target, source, which, which) };
  });
}

function describe(op, a) {
  a = a || {};
  const bits = Object.entries(a).filter(([k, v]) => k !== 'project' && k !== 'info' && v !== undefined)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`);
  return `${op}${bits.length ? ' ' + bits.join(' ') : ''}`.slice(0, 240);
}

// ---------------------------------------------------------------- create

function agentDoc(name) {
  const tpl = fs.readFileSync(path.join(APP_ROOT, 'templates', 'PROJECT_AGENTS.md'), 'utf8');
  return tpl.replace(/\{\{NAME\}\}/g, name).replace(/\{\{APP_ROOT\}\}/g, APP_ROOT);
}

function createProject(dir, opts) {
  opts = opts || {};
  dir = path.resolve(dir);
  if (fs.existsSync(projectFile(dir))) throw new Error(`Project already exists: ${dir}`);
  for (const d of ['media', 'luts', 'exports', '.colab/history', '.colab/cache']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const name = opts.name || path.basename(dir).replace(/\.colab$/, '');
  const p = emptyProject(name, opts.settings);
  const doc = agentDoc(name);
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), doc);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), doc);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.colab/\nexports/\n');
  writeProject(dir, p, opts.source || 'cli', 'create', 'create project');
  return dir;
}

module.exports = {
  SCHEMA, APP_ROOT, BUILTIN_LUT_DIR, VIDEO_EXT, AUDIO_EXT, AUDIO_TRACKS, OPS,
  findProject, projectFile, internalDir, resolveMediaPath, resolveLutPath, listLuts,
  probe, parseRate, normalize, load, readRaw, serialize, commit, undoRedo, recordExternal,
  readLog, appendLog, createProject, videoTimeline, totalDuration, findClip, getMedia, clipDuration,
};
