'use strict';
/*
 * Builds ffmpeg command lines from a project. Used by GUI export, `colab export`,
 * `colab frame` (single graded still for agents to look at) and `colab bake`.
 * No shell is involved: args are passed as an array to spawn().
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const G = require('./grade');
const P = require('./project');

const lutCache = new Map(); // abs path -> {mtime, lut}

function loadUserLut(dir, ref) {
  const abs = P.resolveLutPath(dir, ref);
  if (!abs) return null;
  const mtime = fs.statSync(abs).mtimeMs;
  const hit = lutCache.get(abs);
  if (hit && hit.mtime === mtime) return hit.lut;
  const lut = G.parseCube(fs.readFileSync(abs, 'utf8'));
  lutCache.set(abs, { mtime, lut });
  return lut;
}

/** Write (or reuse) the baked .cube for a clip. Returns null when the look is identity. */
function bakedLutFile(dir, clip) {
  const useLut = clip.lut && clip.lut.file && clip.lut.intensity > 0;
  if (!useLut && G.isIdentityGrade(clip.grade)) return null;
  const userLut = useLut ? loadUserLut(dir, clip.lut.file) : null;
  const key = crypto.createHash('sha1').update(JSON.stringify({
    g: clip.grade, l: useLut ? clip.lut : null,
    m: useLut ? fs.statSync(P.resolveLutPath(dir, clip.lut.file)).mtimeMs : 0,
  })).digest('hex').slice(0, 16);
  const file = P.internalDir(dir, 'cache', 'luts', `${key}.cube`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const baked = G.buildLut(clip.grade, userLut, useLut ? clip.lut.intensity : 0, G.LUT_SIZE);
    fs.writeFileSync(file, G.cubeToText(baked, `clip ${clip.id}`));
  }
  return file;
}

/** RGBA mask: black with alpha = 1 - vignetteFactor. Overlaying it == multiplying by the factor. */
function vignetteMask(dir, w, h, amount) {
  const file = P.internalDir(dir, 'cache', 'masks', `vig-${w}x${h}-${amount}.png`);
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const k = (amount / 100) * 0.85;
  const d = `hypot((X/W-0.5)*2,(Y/H-0.5)*2)/sqrt(2)`;
  const t = `clip((${d}-0.35)/0.65,0,1)`;
  const a = `255*${k}*(${t})*(${t})*(3-2*(${t}))`;
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=${w}x${h},format=rgba`,
    '-vf', `geq=r=0:g=0:b=0:a='${a}'`, '-frames:v', '1', file]);
  return file;
}

function escFilterPath(p) {
  // escape for filtergraph option values
  return p.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/,/g, '\\,').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

const ENCODERS = {
  hevc: ['-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-tag:v', 'hvc1', '-pix_fmt', 'p010le'],
  h264: ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-pix_fmt', 'yuv420p'],
  prores: ['-c:v', 'prores_videotoolbox', '-profile:v', 'hq', '-pix_fmt', 'p210le'],
  x264: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p'],
};

/**
 * Build ffmpeg args.
 * opts: { out, codec, bitrate (Mbps), range: [t0,t1] timeline seconds, frame: t (single still), clips: subset ids, audio: bool }
 */
function buildArgs(dir, project, opts) {
  const p = project;
  const { width: W, height: H } = p.settings;
  const fps = p.settings.fps;
  const tl = P.videoTimeline(p);
  if (!tl.length) throw new Error('Timeline is empty – add a video clip first');
  const total = tl[tl.length - 1].end;

  let t0 = 0, t1 = total;
  if (opts.frame != null) { t0 = Math.max(0, Math.min(total - 0.001, opts.frame)); t1 = t0 + 0.0005; }
  else if (opts.range) { t0 = Math.max(0, opts.range[0]); t1 = Math.min(total, opts.range[1]); }
  if (t1 <= t0) throw new Error('Empty render range');

  const args = ['-hide_banner', '-y', '-nostdin'];
  const filters = [];
  let input = 0;
  const vLabels = [], aLabels = [];
  const withAudio = opts.frame == null && opts.audio !== false;
  const masks = new Map();

  for (const seg of tl) {
    if (seg.end <= t0 || seg.start >= t1) continue;
    const c = seg.clip;
    const m = P.getMedia(p, c.mediaId);
    const src = P.resolveMediaPath(dir, m.path);
    const ss = c.in + Math.max(0, t0 - seg.start);
    const dur = Math.min(seg.end, t1) - Math.max(seg.start, t0);
    const isStill = opts.frame != null;
    args.push('-ss', ss.toFixed(4));
    if (!isStill) args.push('-t', dur.toFixed(4));
    args.push('-i', src);
    const vi = input++;

    const chain = [
      `scale=${W}:${H}:force_original_aspect_ratio=decrease:in_color_matrix=bt709:out_color_matrix=bt709`,
      `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`,
      'setsar=1',
    ];
    if (!isStill) chain.push(`fps=${fps}`);
    if (c.customFilter && c.customFilter.trim()) chain.push(c.customFilter.trim());
    const lut = bakedLutFile(dir, c);
    if (lut) {
      chain.push('scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=gbrp16le');
      chain.push(`lut3d=file='${escFilterPath(lut)}':interp=tetrahedral`);
      chain.push('scale=out_color_matrix=bt709:in_range=pc:out_range=tv');
    }
    chain.push(isStill ? 'format=yuv444p' : 'format=yuv420p10le', 'setpts=PTS-STARTPTS');
    let label = `v${vi}`;
    filters.push(`[${vi}:v]${chain.join(',')}[${label}]`);

    if (c.grade.vignette > 0) {
      const amt = Math.round(c.grade.vignette);
      let mi = masks.get(amt);
      if (mi == null) {
        args.push('-loop', '1', '-i', vignetteMask(dir, W, H, amt));
        mi = input++;
        masks.set(amt, mi);
      }
      const out = `vv${vi}`;
      filters.push(`[${mi}:v]format=rgba,setpts=PTS-STARTPTS[mk${vi}]`);
      filters.push(`[${label}][mk${vi}]overlay=0:0:shortest=1:format=${isStill ? 'yuv444' : 'yuv420p10'}[${out}]`);
      label = out;
    }
    vLabels.push(`[${label}]`);

    if (withAudio) {
      const al = `a${vi}`;
      if (m.hasAudio) {
        filters.push(`[${vi}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${c.volume},apad,atrim=0:${dur.toFixed(4)},asetpts=PTS-STARTPTS[${al}]`);
      } else {
        filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${dur.toFixed(4)}[${al}]`);
      }
      aLabels.push(`[${al}]`);
    }
  }

  const n = vLabels.length;
  let vOut, aOut;
  if (n === 1) {
    vOut = vLabels[0];
    if (withAudio) aOut = aLabels[0];
  } else {
    const inter = vLabels.map((v, i) => v + (withAudio ? aLabels[i] : '')).join('');
    filters.push(`${inter}concat=n=${n}:v=1:a=${withAudio ? 1 : 0}[vcat]${withAudio ? '[acat]' : ''}`);
    vOut = '[vcat]';
    if (withAudio) aOut = '[acat]';
  }

  if (withAudio) {
    const mix = [aOut];
    p.audio.forEach((track) => track.forEach((c) => {
      const cs = c.start, ce = c.start + (c.out - c.in);
      if (ce <= t0 || cs >= t1) return;
      const m = P.getMedia(p, c.mediaId);
      const skip = Math.max(0, t0 - cs);
      const delay = Math.max(0, cs - t0);
      const dur = Math.min(ce, t1) - Math.max(cs, t0);
      args.push('-ss', (c.in + skip).toFixed(4), '-t', dur.toFixed(4), '-i', P.resolveMediaPath(dir, m.path));
      const ai = input++;
      filters.push(`[${ai}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${c.volume},asetpts=PTS-STARTPTS,adelay=${Math.round(delay * 1000)}:all=1[t${ai}]`);
      mix.push(`[t${ai}]`);
    }));
    if (mix.length > 1) {
      filters.push(`${mix.join('')}amix=inputs=${mix.length}:normalize=0:duration=first:dropout_transition=0[amix]`);
      aOut = '[amix]';
    }
  }

  args.push('-filter_complex', filters.join(';'), '-map', vOut);
  if (withAudio) args.push('-map', aOut);

  if (opts.frame != null) {
    args.push('-frames:v', '1', opts.out);
    return { args, duration: 0 };
  }

  const enc = ENCODERS[opts.codec || 'hevc'];
  if (!enc) throw new Error(`Unknown codec ${opts.codec}. Use: ${Object.keys(ENCODERS).join(', ')}`);
  args.push(...enc);
  if (opts.codec !== 'x264' && opts.codec !== 'prores') {
    const mbps = opts.bitrate || defaultBitrate(W, H, P.parseRate(fps));
    args.push('-b:v', `${mbps}M`);
  }
  args.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
  if (withAudio) args.push('-c:a', 'aac', '-b:a', '320k');
  args.push('-movflags', '+faststart', '-progress', 'pipe:1', '-stats_period', '0.5', opts.out);
  return { args, duration: t1 - t0 };
}

function defaultBitrate(w, h, fps) {
  const px = w * h * (fps || 30);
  return Math.max(8, Math.round(px / 5.5e6)); // 4K60 ≈ 90 Mbps, 1080p30 ≈ 11 Mbps
}

/** Run a render. onProgress(fraction). Returns a handle {promise, cancel}. */
function run(dir, project, opts, onProgress) {
  const { args, duration } = buildArgs(dir, project, opts);
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  proc.stdout.on('data', (b) => {
    const m = /out_time_us=(\d+)/g;
    let x, last;
    while ((x = m.exec(b.toString()))) last = x;
    if (last && duration && onProgress) onProgress(Math.min(1, +last[1] / 1e6 / duration));
  });
  proc.stderr.on('data', (b) => { err = (err + b.toString()).slice(-8000); });
  const promise = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code, sig) => {
      if (code === 0) { if (onProgress) onProgress(1); resolve(opts.out); }
      else reject(new Error(sig ? `ffmpeg killed (${sig})` : `ffmpeg failed (${code}):\n${err}`));
    });
  });
  return { promise, cancel: () => proc.kill('SIGTERM'), args };
}

function thumbnail(dir, media) {
  const file = P.internalDir(dir, 'cache', 'thumbs', `${media.id}.jpg`);
  if (fs.existsSync(file)) return file;
  if (media.kind !== 'video') return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const t = Math.min(1, (media.duration || 0) / 2);
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(t), '-i', P.resolveMediaPath(dir, media.path), '-frames:v', '1', '-vf', 'scale=240:-2', file]);
    return file;
  } catch (_) { return null; }
}

/** Preview proxy (H.264 8-bit, <=1920 wide, same fps/timing) – decodable by Chromium, light to play. */
function proxyPath(dir, media) {
  const abs = P.resolveMediaPath(dir, media.path);
  let mtime = 0;
  try { mtime = fs.statSync(abs).mtimeMs; } catch (_) { /* missing */ }
  const key = crypto.createHash('sha1').update(`${abs}|${mtime}`).digest('hex').slice(0, 12);
  return P.internalDir(dir, 'cache', 'proxies', `${media.id}-${key}.mp4`);
}

function makeProxy(dir, media) {
  const out = proxyPath(dir, media);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = out.replace(/\.mp4$/, '.part.mp4');
  const args = ['-hide_banner', '-v', 'error', '-y', '-nostdin', '-i', P.resolveMediaPath(dir, media.path),
    '-map', '0:v:0', '-map', '0:a:0?', '-vf', "scale='min(1920,iw)':-2:in_color_matrix=bt709:out_color_matrix=bt709,format=yuv420p",
    '-c:v', 'h264_videotoolbox', '-b:v', '16M', '-g', '15', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmp];
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  proc.stderr.on('data', (b) => { err = (err + b).slice(-4000); });
  return new Promise((resolve, reject) => proc.on('close', (code) => {
    if (code === 0) { fs.renameSync(tmp, out); resolve(out); } else reject(new Error(`proxy failed: ${err}`));
  }));
}

/** Can Chromium most likely play this directly? (8-bit H.264 / VP9 / AV1, <= 1080p-ish) */
function needsProxy(media) {
  if (media.kind !== 'video') return false;
  const okCodec = ['h264', 'vp8', 'vp9', 'av1'].includes(media.codec);
  const okFmt = !media.pixFmt || media.pixFmt === 'yuv420p' || media.pixFmt === 'yuvj420p';
  return !(okCodec && okFmt && media.width <= 2560);
}

module.exports = { buildArgs, run, thumbnail, bakedLutFile, loadUserLut, ENCODERS, proxyPath, makeProxy, needsProxy };
