'use strict';
// Core tests: grade math, LUT I/O, ops + undo, ffmpeg arg building. Run: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const G = require('../src/core/grade');
const P = require('../src/core/project');
const R = require('../src/core/render');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t('identity grade bakes to identity LUT', () => {
  const l = G.buildLut({}, null, 0, 9);
  for (let i = 0; i < l.data.length; i += 3) {
    const k = i / 3, r = (k % 9) / 8, g = (Math.floor(k / 9) % 9) / 8, b = Math.floor(k / 81) / 8;
    assert(Math.abs(l.data[i] - r) < 1e-6 && Math.abs(l.data[i + 1] - g) < 1e-6 && Math.abs(l.data[i + 2] - b) < 1e-6);
  }
});

t('warm temperature raises red, lowers blue', () => {
  const [r, , b] = G.applyPrimaries([0.5, 0.5, 0.5], { ...G.DEFAULT_GRADE, temperature: 50 });
  assert(r > 0.5 && b < 0.5);
});

t('cube text round-trips and samples', () => {
  const l = G.buildLut({ contrast: 30 }, null, 0, 17);
  const back = G.parseCube(G.cubeToText(l));
  assert.strictEqual(back.size, 17);
  const s = G.sampleCube(back, [0.25, 0.5, 0.75]);
  const d = G.applyPrimaries([0.25, 0.5, 0.75], G.normalizeGrade({ contrast: 30 }));
  s.forEach((v, i) => assert(Math.abs(v - d[i]) < 0.01));
});

t('builtin LUTs parse', () => {
  for (const l of P.listLuts(null)) G.parseCube(fs.readFileSync(P.resolveLutPath(null, l.ref), 'utf8'));
});

// ---- ops on a synthetic project
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-test-'));
const dir = path.join(tmp, 'T.colab');
const vid = path.join(tmp, 'v.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-shortest', '-pix_fmt', 'yuv420p', vid]);
P.createProject(dir);
const c = (op, a) => P.commit(dir, 'test', op, a).result;

t('import sets project settings from first video', () => {
  const { mediaId } = c('import_media', { path: vid });
  const p = P.load(dir);
  assert.strictEqual(p.settings.width, 320);
  assert.strictEqual(p.media[0].id, mediaId);
});

t('add / trim / split / move / remove', () => {
  const m = P.load(dir).media[0].id;
  const a = c('add_clip', { mediaId: m }).clipId;
  c('trim_clip', { clipId: a, in: 1, out: 3 });
  const b = c('split_clip', { clipId: a, time: 1 }).clipId;
  let p = P.load(dir);
  assert.deepStrictEqual(p.video.map((x) => [x.in, x.out]), [[1, 2], [2, 3]]);
  c('move_clip', { clipId: b, index: 0 });
  p = P.load(dir);
  assert.strictEqual(p.video[0].id, b);
  assert.strictEqual(P.totalDuration(p), 2);
  c('add_audio', { mediaId: m, track: 3, start: 0.5, volume: 0.5 });
  assert.strictEqual(P.load(dir).audio[2].length, 1);
});

t('grade + lut + undo/redo', () => {
  c('set_grade', { clipId: 'all', grade: { temperature: 40, vignette: 30 } });
  c('set_lut', { clipId: '#1', file: 'builtin:Warm_Drama.cube', intensity: 0.5 });
  assert.strictEqual(P.load(dir).video[0].lut.intensity, 0.5);
  P.undoRedo(dir, 'test', 'undo');
  assert.strictEqual(P.load(dir).video[0].lut.file, null);
  P.undoRedo(dir, 'test', 'redo');
  assert.strictEqual(P.load(dir).video[0].lut.file, 'builtin:Warm_Drama.cube');
});

t('direct edits survive normalize', () => {
  const j = JSON.parse(P.readRaw(dir));
  j.video[0].grade.contrast = 999; j.agentNotes = 'hello';
  const p = P.normalize(j);
  assert.strictEqual(p.video[0].grade.contrast, 100);
  assert.strictEqual(p.agentNotes, 'hello');
});

t('export args include lut3d, vignette, concat, amix', () => {
  const { args } = R.buildArgs(dir, P.load(dir), { out: path.join(tmp, 'o.mp4'), codec: 'h264' });
  const fc = args[args.indexOf('-filter_complex') + 1];
  for (const k of ['lut3d=', 'overlay=', 'concat=n=2', 'amix=']) assert(fc.includes(k), k);
});

t('export renders', () => {
  const out = path.join(tmp, 'o.mp4');
  const { args } = R.buildArgs(dir, P.load(dir), { out, codec: 'x264' });
  execFileSync('ffmpeg', args, { stdio: 'ignore' });
  const d = +execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString();
  assert(Math.abs(d - 2) < 0.1, `duration ${d}`);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
