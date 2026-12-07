'use strict';
// Generates the built-in creative LUTs in ../luts (33^3 .cube).
const fs = require('fs');
const path = require('path');
const G = require('../src/core/grade');

const N = 33;
const clamp = (x) => Math.min(1, Math.max(0, x));
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const smooth = (x) => x * x * (3 - 2 * x);
const mix = (a, b, t) => a + (b - a) * t;
const sCurve = (x, k) => clamp(mix(x, smooth(clamp(x)), k));

const looks = {
  Warm_Drama: ([r, g, b]) => {
    let c = G.applyPrimaries([r, g, b], { ...G.DEFAULT_GRADE, temperature: 35, contrast: 25, shadows: -20, highlights: -10, saturation: -5 });
    const l = luma(...c);
    return [sCurve(c[0] + 0.03 * l, 0.3), sCurve(c[1], 0.3), sCurve(c[2] - 0.03 * (1 - l), 0.3)];
  },
  Teal_Orange: ([r, g, b]) => {
    const l = luma(r, g, b);
    const sh = 1 - l, hi = l;
    let c = [r + 0.08 * hi - 0.06 * sh, g + 0.02 * hi + 0.02 * sh, b - 0.08 * hi + 0.07 * sh];
    c = G.applyPrimaries(c.map(clamp), { ...G.DEFAULT_GRADE, contrast: 15, vibrance: 15 });
    return c.map((x) => sCurve(x, 0.2));
  },
  Bleach_Bypass: ([r, g, b]) => {
    const l = luma(r, g, b);
    return [r, g, b].map((x) => sCurve(mix(x, l, 0.55), 0.6));
  },
  Mono_Film: ([r, g, b]) => {
    const l = sCurve(clamp(0.3 * r + 0.59 * g + 0.11 * b), 0.45);
    return [clamp(l * 1.02 + 0.01), l, clamp(l * 0.96)];
  },
  Golden_Hour: ([r, g, b]) => {
    const c = G.applyPrimaries([r, g, b], { ...G.DEFAULT_GRADE, temperature: 55, tint: 8, exposure: 0.15, highlights: -15, shadows: 10, vibrance: 20 });
    return c.map((x) => sCurve(x, 0.15));
  },
  Cool_Night: ([r, g, b]) => {
    const c = G.applyPrimaries([r, g, b], { ...G.DEFAULT_GRADE, temperature: -45, exposure: -0.4, contrast: 20, saturation: -25 });
    return c.map((x) => sCurve(x, 0.2));
  },
};

const outDir = path.join(__dirname, '..', 'luts');
fs.mkdirSync(outDir, { recursive: true });
for (const [name, fn] of Object.entries(looks)) {
  const data = new Float32Array(N * N * N * 3);
  let o = 0;
  for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
    const v = fn([r / (N - 1), g / (N - 1), b / (N - 1)]).map(clamp);
    data[o++] = v[0]; data[o++] = v[1]; data[o++] = v[2];
  }
  fs.writeFileSync(path.join(outDir, `${name}.cube`), G.cubeToText({ size: N, data }, name.replace(/_/g, ' ')));
  console.log(`wrote luts/${name}.cube`);
}
