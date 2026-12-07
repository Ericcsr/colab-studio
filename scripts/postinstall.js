'use strict';
// node-pty prebuilds ship spawn-helper without the exec bit on some npm versions -> "posix_spawnp failed".
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..', 'node_modules', 'node-pty');
for (const dir of ['prebuilds', 'build/Release']) {
  const base = path.join(root, dir);
  if (!fs.existsSync(base)) continue;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name === 'spawn-helper') { fs.chmodSync(p, 0o755); console.log(`chmod +x ${path.relative(root, p)}`); }
  });
  walk(base);
}
