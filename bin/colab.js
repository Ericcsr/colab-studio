#!/usr/bin/env node
'use strict';
/*
 * colab — command line interface to colab-studio projects.
 * Every edit goes through the same op layer the GUI uses (src/core/project.js),
 * so the open GUI updates live.
 */
const fs = require('fs');
const path = require('path');
const P = require('../src/core/project');
const R = require('../src/core/render');
const G = require('../src/core/grade');

const SOURCE = process.env.COLAB_SOURCE || 'cli';

const HELP = `colab — colab-studio CLI (edits show up live in the GUI)

Project selection: --project <dir> | $COLAB_PROJECT | nearest folder with project.json
Clip selectors: clip id (c1a2b3), "#N" (Nth video clip, 1-based) or "all"
Times are in seconds.

  colab new <dir> [--name N] [--width W --height H --fps 30000/1001]
  colab info [--json]                      show timeline, media, grades
  colab import <file...>                   add media to the bin (prints media ids)
  colab add <mediaId|file> [--in S --out S --index I --volume V]
                                           append (or insert) a video clip
  colab trim <clip> [--in S] [--out S] [--start S]
  colab move <clip> --index I              reorder video clip (0-based)
  colab move <audioClip> [--start S] [--track 1-3]
  colab split <clip> --time T              split at timeline time
  colab split <clip> --source-time T       split at source-media time
  colab remove <clip>
  colab grade <clip|all> [--exposure E --temperature T --tint T --contrast C
               --highlights H --shadows S --saturation S --vibrance V --vignette V] [--replace]
  colab reset <clip|all>                   reset grade + LUT
  colab copy-grade <fromClip> <toClip|all>
  colab lut <clip|all> <file.cube|builtin:Name.cube|none> [--intensity 0..1]
  colab luts                               list available LUTs
  colab filter <clip|all> "<ffmpeg filters>"   export-time custom filter (use 'bake' to preview)
  colab bake <clip>                        render clip (incl. custom filter) to media/ and relink
  colab volume <clip> <0..2>
  colab audio <mediaId|file> [--track 1-3 --start S --in S --out S --volume V]
  colab settings [--width W --height H --fps F --name N]
  colab frame <time> <out.jpg>             render one graded frame (to inspect a look)
  colab export [out.mp4] [--codec hevc|h264|prores|x264] [--bitrate Mbps] [--from S --to S]
  colab undo | colab redo
  colab log [N]                            recent activity from all sources
  colab ops                                list low-level ops
  colab op <name> '<json args>'            run any op directly
`;

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('--') && isNaN(+next))) flags[k] = true;
      else { flags[k] = next; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

const fmt = (t) => {
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
};

function numFlags(flags, keys) {
  const o = {};
  for (const k of keys) if (flags[k] !== undefined && flags[k] !== true) o[k] = +flags[k];
  return o;
}

function ensureMedia(dir, ref) {
  const p = P.load(dir);
  if (p.media.some((m) => m.id === ref)) return ref;
  if (fs.existsSync(path.resolve(ref))) {
    return P.commit(dir, SOURCE, 'import_media', { path: path.resolve(ref) }).result.mediaId;
  }
  throw new Error(`"${ref}" is neither a media id nor an existing file`);
}

function printInfo(dir, asJson) {
  const p = P.load(dir);
  if (asJson) { console.log(JSON.stringify(p, null, 2)); return; }
  const s = p.settings;
  console.log(`${p.name}  —  ${s.width}x${s.height} @ ${s.fps} fps  —  ${fmt(P.totalDuration(p))}  (rev ${p.meta.rev})`);
  console.log(`dir: ${dir}\n\nMedia:`);
  for (const m of p.media) console.log(`  ${m.id}  ${m.kind.padEnd(5)} ${fmt(m.duration)}  ${m.width ? m.width + 'x' + m.height : ''}  ${m.path}`);
  console.log('\nVideo track (V1):');
  for (const seg of P.videoTimeline(p)) {
    const c = seg.clip;
    const g = Object.entries(c.grade).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(' ');
    const lut = c.lut.file ? ` lut=${c.lut.file}@${c.lut.intensity}` : '';
    const cf = c.customFilter ? ` filter="${c.customFilter}"` : '';
    console.log(`  #${seg.index + 1} ${c.id}  [${fmt(seg.start)}–${fmt(seg.end)}]  src ${c.in.toFixed(2)}–${c.out.toFixed(2)} of ${c.mediaId}  vol=${c.volume}${g ? '  ' + g : ''}${lut}${cf}`);
  }
  p.audio.forEach((t, i) => {
    console.log(`\nAudio track A${i + 1}:`);
    if (!t.length) console.log('  (empty)');
    for (const c of t) console.log(`  ${c.id}  at ${fmt(c.start)}  src ${c.in.toFixed(2)}–${c.out.toFixed(2)} of ${c.mediaId}  vol=${c.volume}`);
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  if (!cmd || cmd === 'help' || flags.help) { console.log(HELP); return; }

  if (cmd === 'new') {
    if (!pos[0]) throw new Error('usage: colab new <dir>');
    const settings = {};
    if (flags.width) settings.width = +flags.width;
    if (flags.height) settings.height = +flags.height;
    if (flags.fps) settings.fps = String(flags.fps);
    const d = P.createProject(pos[0], { name: flags.name, settings, source: SOURCE });
    console.log(`Created ${d}`);
    return;
  }
  if (cmd === 'ops') { console.log(Object.keys(P.OPS).join('\n')); return; }
  if (cmd === 'luts') {
    let dir = null;
    try { dir = P.findProject(flags.project); } catch (_) { /* builtin only */ }
    for (const l of P.listLuts(dir)) console.log(l.ref);
    return;
  }

  const dir = P.findProject(flags.project);
  const commit = (op, args) => P.commit(dir, SOURCE, op, args);
  const one = (sel) => {
    const p = P.load(dir);
    if (/^#\d+$/.test(sel)) { const c = p.video[+sel.slice(1) - 1]; if (!c) throw new Error(`No clip ${sel}`); return c.id; }
    return sel;
  };

  switch (cmd) {
    case 'info': printInfo(dir, flags.json); break;
    case 'import':
      for (const f of pos) {
        const r = commit('import_media', { path: path.resolve(f) }).result;
        console.log(`${r.mediaId}${r.existing ? ' (already imported)' : ''}  ${f}`);
      }
      break;
    case 'add': {
      const mediaId = ensureMedia(dir, pos[0]);
      const r = commit('add_clip', { mediaId, ...numFlags(flags, ['in', 'out', 'index', 'volume']) }).result;
      console.log(`${r.clipId} at index ${r.index}`);
      break;
    }
    case 'trim': commit('trim_clip', { clipId: one(pos[0]), ...numFlags(flags, ['in', 'out', 'start']) }); break;
    case 'move': {
      const a = { clipId: one(pos[0]), ...numFlags(flags, ['index', 'start']) };
      if (flags.track) a.track = +flags.track - 1;
      commit('move_clip', a);
      break;
    }
    case 'split': {
      const a = { clipId: one(pos[0]) };
      if (flags.sourceTime != null) a.sourceTime = +flags.sourceTime; else a.time = +flags.time;
      console.log(commit('split_clip', a).result.clipId);
      break;
    }
    case 'remove': commit('remove_clip', { clipId: one(pos[0]) }); break;
    case 'grade': {
      const grade = numFlags(flags, Object.keys(G.DEFAULT_GRADE));
      if (!Object.keys(grade).length && !flags.replace) throw new Error('No grade values given');
      commit('set_grade', { clipId: pos[0], grade, replace: !!flags.replace });
      break;
    }
    case 'reset': commit('reset_grade', { clipId: pos[0] }); break;
    case 'copy-grade': commit('copy_grade', { fromClipId: one(pos[0]), toClipId: pos[1] }); break;
    case 'lut': {
      let file = pos[1];
      if (file === 'none') file = null;
      else if (file && !file.startsWith('builtin:') && fs.existsSync(path.resolve(file))) file = path.resolve(file);
      const a = { clipId: pos[0], file };
      if (flags.intensity != null) a.intensity = +flags.intensity;
      if (pos[1] === undefined) delete a.file;
      commit('set_lut', a);
      break;
    }
    case 'filter': commit('set_custom_filter', { clipId: pos[0], filter: pos[1] || '' }); break;
    case 'volume': commit('set_volume', { clipId: one(pos[0]), volume: +pos[1] }); break;
    case 'audio': {
      const mediaId = ensureMedia(dir, pos[0]);
      const a = { mediaId, ...numFlags(flags, ['track', 'start', 'in', 'out', 'volume']) };
      console.log(commit('add_audio', a).result.clipId);
      break;
    }
    case 'settings': commit('set_settings', { ...numFlags(flags, ['width', 'height']), fps: flags.fps, name: flags.name }); break;
    case 'frame': {
      const out = path.resolve(pos[1] || path.join(dir, 'exports', `frame-${pos[0]}.jpg`));
      await R.run(dir, P.load(dir), { frame: +pos[0], out }).promise;
      console.log(out);
      break;
    }
    case 'export': {
      const p = P.load(dir);
      const out = path.resolve(pos[0] || path.join(dir, 'exports', `${p.name.replace(/[^\w.-]+/g, '_')}.mp4`));
      const opts = { out, codec: flags.codec || 'hevc', bitrate: flags.bitrate ? +flags.bitrate : undefined };
      if (flags.from != null || flags.to != null) opts.range = [+(flags.from || 0), flags.to != null ? +flags.to : Infinity];
      let lastPct = -1;
      const h = R.run(dir, p, opts, (f) => {
        const pct = Math.floor(f * 100);
        if (pct !== lastPct && pct % 5 === 0) { process.stderr.write(`\rexporting… ${pct}%`); lastPct = pct; }
      });
      await h.promise;
      process.stderr.write('\n');
      P.appendLog(dir, { at: new Date().toISOString(), source: SOURCE, op: 'export', summary: `export ${out}` });
      console.log(out);
      break;
    }
    case 'bake': {
      const p = P.load(dir);
      const id = one(pos[0]);
      const f = P.findClip(p, id);
      if (f.kind !== 'video') throw new Error('bake works on video clips');
      const seg = P.videoTimeline(p)[f.index];
      const m = P.getMedia(p, f.clip.mediaId);
      // Render only the custom filter (grade stays live/editable), keep full source so trims still work.
      const tmp = JSON.parse(JSON.stringify(p));
      const tc = tmp.video[f.index];
      tc.grade = G.normalizeGrade({}); tc.lut = { file: null, intensity: 1 };
      tc.in = 0; tc.out = m.duration;
      tmp.video = [tc];
      tmp.settings = { ...tmp.settings, width: m.width, height: m.height, fps: m.fps || tmp.settings.fps };
      tmp.audio = tmp.audio.map(() => []);
      const out = path.join(dir, 'media', `${path.parse(m.name || m.path).name}-baked-${Date.now().toString(36)}.mp4`);
      await R.run(dir, tmp, { out, codec: 'hevc' }, null).promise;
      const r = commit('import_media', { path: out, keepSettings: true }).result;
      const cur = P.load(dir).video.find((c) => c.id === id);
      commit('replace_project', { project: (() => {
        const q = P.load(dir);
        const c = q.video.find((x) => x.id === id);
        c.mediaId = r.mediaId; c.customFilter = '';
        c.in = cur.in; c.out = cur.out;
        return q;
      })() });
      console.log(`baked ${id} -> ${out} (timeline ${seg.start.toFixed(2)}s)`);
      break;
    }
    case 'undo': case 'redo': P.undoRedo(dir, SOURCE, cmd); console.log(`${cmd} ok`); break;
    case 'log':
      for (const e of P.readLog(dir, +pos[0] || 30)) console.log(`${e.at}  [${e.source}]  ${e.summary}`);
      break;
    case 'op': {
      const r = commit(pos[0], pos[1] ? JSON.parse(pos[1]) : {});
      console.log(JSON.stringify(r.result));
      break;
    }
    default:
      throw new Error(`Unknown command "${cmd}". Run "colab help".`);
  }
}

main().catch((e) => { console.error(`colab: ${e.message}`); process.exit(1); });
