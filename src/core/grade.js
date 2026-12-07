/*
 * Shared color math. Loaded both by Node (CLI / main process / ffmpeg export)
 * and by the renderer via <script>, so the GUI preview and the exported file are
 * produced from exactly the same function.
 *
 * A clip's look = optional user LUT (mixed by intensity) followed by the
 * primary adjustments below. The whole thing is baked into one 3D LUT:
 *   - preview: uploaded as a WebGL 3D texture
 *   - export:  written as a .cube file and applied with ffmpeg lut3d
 * Vignette is spatial, so it is handled separately (shader / overlay mask).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ColabGrade = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_GRADE = Object.freeze({
    exposure: 0,    // stops, -3..3
    temperature: 0, // -100 (cool) .. 100 (warm)
    tint: 0,        // -100 (green) .. 100 (magenta)
    contrast: 0,    // -100..100
    highlights: 0,  // -100..100
    shadows: 0,     // -100..100
    saturation: 0,  // -100..100
    vibrance: 0,    // -100..100
    vignette: 0,    // 0..100 (spatial, not part of the LUT)
  });

  const RANGES = {
    exposure: [-3, 3], temperature: [-100, 100], tint: [-100, 100],
    contrast: [-100, 100], highlights: [-100, 100], shadows: [-100, 100],
    saturation: [-100, 100], vibrance: [-100, 100], vignette: [0, 100],
  };

  const LUT_SIZE = 33;

  function normalizeGrade(g) {
    const out = {};
    for (const k of Object.keys(DEFAULT_GRADE)) {
      let v = g && typeof g[k] === 'number' && isFinite(g[k]) ? g[k] : DEFAULT_GRADE[k];
      const [lo, hi] = RANGES[k];
      out[k] = Math.min(hi, Math.max(lo, v));
    }
    return out;
  }

  function isIdentityGrade(g) {
    return Object.keys(DEFAULT_GRADE).every((k) => k === 'vignette' || (g[k] || 0) === 0);
  }

  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  /** Primary adjustments on display-referred (gamma encoded) RGB in 0..1. */
  function applyPrimaries(rgb, g) {
    let [r, gr, b] = rgb;

    if (g.exposure) {
      const m = Math.pow(2, g.exposure);
      r = Math.pow(Math.pow(r, 2.2) * m, 1 / 2.2);
      gr = Math.pow(Math.pow(gr, 2.2) * m, 1 / 2.2);
      b = Math.pow(Math.pow(b, 2.2) * m, 1 / 2.2);
    }

    if (g.temperature || g.tint) {
      const t = g.temperature / 100, m = g.tint / 100;
      r *= 1 + 0.18 * t + 0.05 * m;
      gr *= 1 + 0.03 * t - 0.15 * m;
      b *= 1 - 0.18 * t + 0.05 * m;
    }

    if (g.contrast) {
      const c = 1 + g.contrast / 100;
      const p = 0.45; // pivot slightly below mid grey for a more filmic feel
      r = (r - p) * c + p; gr = (gr - p) * c + p; b = (b - p) * c + p;
    }

    if (g.shadows || g.highlights) {
      const l = clamp01(luma(r, gr, b));
      const sh = (g.shadows / 100) * 0.35 * Math.pow(1 - l, 3);
      const hi = (g.highlights / 100) * 0.35 * Math.pow(l, 3);
      r += sh + hi; gr += sh + hi; b += sh + hi;
    }

    if (g.saturation || g.vibrance) {
      const l = luma(r, gr, b);
      let s = 1 + g.saturation / 100;
      if (g.vibrance) {
        const mx = Math.max(r, gr, b), mn = Math.min(r, gr, b);
        const curSat = mx > 1e-6 ? (mx - mn) / mx : 0;
        s *= 1 + (g.vibrance / 100) * (1 - clamp01(curSat));
      }
      r = l + (r - l) * s; gr = l + (gr - l) * s; b = l + (b - l) * s;
    }

    return [clamp01(r), clamp01(gr), clamp01(b)];
  }

  // ---------- .cube parsing / sampling ----------

  function parseCube(text) {
    let size = 0;
    let domainMin = [0, 0, 0], domainMax = [1, 1, 1];
    const values = [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line[0] === '#') continue;
      const parts = line.split(/\s+/);
      const key = parts[0].toUpperCase();
      if (key === 'LUT_3D_SIZE') size = parseInt(parts[1], 10);
      else if (key === 'DOMAIN_MIN') domainMin = parts.slice(1, 4).map(Number);
      else if (key === 'DOMAIN_MAX') domainMax = parts.slice(1, 4).map(Number);
      else if (key === 'LUT_1D_SIZE') throw new Error('1D LUTs are not supported (need LUT_3D_SIZE)');
      else if (/^[-+0-9.eE]/.test(parts[0]) && parts.length >= 3) {
        values.push(+parts[0], +parts[1], +parts[2]);
      }
    }
    if (!size) throw new Error('Not a 3D .cube file (missing LUT_3D_SIZE)');
    if (values.length !== size * size * size * 3) {
      throw new Error(`.cube has ${values.length / 3} entries, expected ${size ** 3}`);
    }
    return { size, domainMin, domainMax, data: Float32Array.from(values) };
  }

  /** Trilinear sample; data order is r fastest, then g, then b (.cube standard). */
  function sampleCube(lut, rgb) {
    const N = lut.size, d = lut.data;
    const idx = [0, 1, 2].map((i) => {
      const x = clamp01((rgb[i] - lut.domainMin[i]) / (lut.domainMax[i] - lut.domainMin[i])) * (N - 1);
      const i0 = Math.min(N - 2, Math.floor(x));
      return [i0, x - i0];
    });
    const [[r0, fr], [g0, fg], [b0, fb]] = idx;
    const out = [0, 0, 0];
    for (let db = 0; db < 2; db++) for (let dg = 0; dg < 2; dg++) for (let dr = 0; dr < 2; dr++) {
      const w = (dr ? fr : 1 - fr) * (dg ? fg : 1 - fg) * (db ? fb : 1 - fb);
      if (!w) continue;
      const o = ((r0 + dr) + (g0 + dg) * N + (b0 + db) * N * N) * 3;
      out[0] += d[o] * w; out[1] += d[o + 1] * w; out[2] += d[o + 2] * w;
    }
    return out;
  }

  /** Full per-pixel transform (minus vignette). */
  function gradePixel(rgb, grade, userLut, intensity) {
    let c = rgb;
    if (userLut && intensity > 0) {
      const l = sampleCube(userLut, c);
      c = [0, 1, 2].map((i) => c[i] + (l[i] - c[i]) * intensity);
    }
    return applyPrimaries(c, grade);
  }

  /** Bake grade (+ optional user LUT) into a size^3 RGB Float32Array (r fastest). */
  function buildLut(grade, userLut, intensity, size) {
    size = size || LUT_SIZE;
    const g = normalizeGrade(grade);
    const k = intensity == null ? 1 : intensity;
    const out = new Float32Array(size * size * size * 3);
    let o = 0;
    for (let b = 0; b < size; b++) for (let gg = 0; gg < size; gg++) for (let r = 0; r < size; r++) {
      const v = gradePixel([r / (size - 1), gg / (size - 1), b / (size - 1)], g, userLut, k);
      out[o++] = v[0]; out[o++] = v[1]; out[o++] = v[2];
    }
    return { size, data: out };
  }

  function cubeToText(lut, title) {
    const lines = [`TITLE "${(title || 'colab-studio').replace(/"/g, '')}"`, `LUT_3D_SIZE ${lut.size}`];
    const d = lut.data;
    for (let i = 0; i < d.length; i += 3) {
      lines.push(`${d[i].toFixed(6)} ${d[i + 1].toFixed(6)} ${d[i + 2].toFixed(6)}`);
    }
    return lines.join('\n') + '\n';
  }

  /** Vignette darkening factor at normalized position (u,v in 0..1). Mirrors shader + mask. */
  function vignetteFactor(u, v, amount) {
    const dx = (u - 0.5) * 2, dy = (v - 0.5) * 2;
    const d = Math.sqrt(dx * dx + dy * dy) / Math.SQRT2;
    const t = clamp01((d - 0.35) / 0.65);
    return 1 - (amount / 100) * 0.85 * t * t * (3 - 2 * t);
  }

  return {
    DEFAULT_GRADE, RANGES, LUT_SIZE,
    normalizeGrade, isIdentityGrade, applyPrimaries, parseCube, sampleCube,
    gradePixel, buildLut, cubeToText, vignetteFactor,
  };
});
