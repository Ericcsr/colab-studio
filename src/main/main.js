'use strict';
/*
 * Electron main process.
 * - Owns the open project: applies GUI edits through the shared op layer,
 *   watches project.json / media/ / luts/ / activity log for changes made by
 *   the CLI or by agents editing files directly, and pushes them to the UI.
 * - Serves local media to the renderer over a private `media://` scheme
 *   (no network listener; only files belonging to the open project).
 * - Hosts terminal sessions (node-pty) for Claude Code / Cursor / a shell.
 */
const { app, BrowserWindow, ipcMain, dialog, protocol, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Readable } = require('stream');
const { execFile } = require('child_process');
const P = require('../core/project');
const R = require('../core/render');

const APP_ROOT = P.APP_ROOT;
const BIN_DIR = path.join(APP_ROOT, 'bin');
const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');

const DEFAULT_CONFIG = {
  recent: [],
  launchers: [
    { name: 'Claude Code', cmd: 'claude' },
    { name: 'Cursor Agent', cmd: 'cursor-agent' },
  ],
};

let win = null;
let config = { ...DEFAULT_CONFIG };
const state = {
  dir: null,
  lastText: null,     // last project.json text we know about
  lastNonce: null,    // lastWriter.nonce of lastText
  watchers: [],
  logSize: 0,
  exportJob: null,
  pending: new Map(), // media-folder files waiting to settle
};
const ptys = new Map();

// ------------------------------------------------------------ config

function loadConfig() {
  try { config = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')) }; } catch (_) { /* defaults */ }
}
function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(config, null, 2));
}

// ------------------------------------------------------------ media:// protocol

protocol.registerSchemesAsPrivileged([{
  scheme: 'media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.jpg': 'image/jpeg', '.png': 'image/png',
};

/** Only files that belong to the open project may be served. */
function isServable(abs) {
  if (!state.dir) return false;
  const inside = (root) => { const r = path.relative(root, abs); return r && !r.startsWith('..') && !path.isAbsolute(r); };
  if (inside(state.dir)) return true;
  try {
    const p = P.load(state.dir);
    return p.media.some((m) => P.resolveMediaPath(state.dir, m.path) === abs);
  } catch (_) { return false; }
}

function mediaUrl(abs) { return `media://local/${encodeURIComponent(abs)}`; }

function handleMedia(req) {
  const u = new URL(req.url);
  const abs = path.resolve(decodeURIComponent(u.pathname.replace(/^\//, '')));
  if (!isServable(abs) || !fs.existsSync(abs)) return new Response('not found', { status: 404 });
  const size = fs.statSync(abs).size;
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' };
  const range = req.headers.get('range');
  const m = range && /bytes=(\d*)-(\d*)/.exec(range);
  if (m) {
    let start = m[1] ? +m[1] : 0;
    let end = m[2] ? Math.min(+m[2], size - 1) : size - 1;
    if (!m[1] && m[2]) { start = size - +m[2]; end = size - 1; }
    if (start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    const body = Readable.toWeb(fs.createReadStream(abs, { start, end }));
    return new Response(body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
  }
  return new Response(Readable.toWeb(fs.createReadStream(abs)), { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
}

// ------------------------------------------------------------ project lifecycle

function send(ch, payload) { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); }

function nonceOf(text) {
  try { const j = JSON.parse(text); return (j.meta && j.meta.lastWriter && j.meta.lastWriter.nonce) || null; } catch (_) { return undefined; }
}

function remember(text) { state.lastText = text; state.lastNonce = nonceOf(text); }

function payload(project) {
  return {
    dir: state.dir,
    project,
    luts: P.listLuts(state.dir),
    urls: Object.fromEntries(project.media.map((m) => [m.id, previewUrl(m)])),
    proxying: project.media.filter((m) => R.needsProxy(m) && !fs.existsSync(R.proxyPath(state.dir, m))).map((m) => m.id),
    thumbs: Object.fromEntries(project.media.map((m) => {
      const t = R.thumbnail(state.dir, m);
      return [m.id, t ? mediaUrl(t) + `?v=${m.path.length}` : null];
    })),
  };
}

// ------------------------------------------------------------ preview proxies

const proxyJobs = new Map(); // proxy path -> promise

function previewUrl(m) {
  if (R.needsProxy(m)) {
    const px = R.proxyPath(state.dir, m);
    if (fs.existsSync(px)) return mediaUrl(px);
    ensureProxy(m);
    return null; // not ready yet; renderer shows "building preview"
  }
  return mediaUrl(P.resolveMediaPath(state.dir, m.path));
}

function ensureProxy(m) {
  const dir = state.dir;
  const px = R.proxyPath(dir, m);
  if (proxyJobs.has(px)) return;
  const job = R.makeProxy(dir, m).then(() => {
    proxyJobs.delete(px);
    if (state.dir !== dir) return;
    send('media:proxy', { mediaId: m.id, url: mediaUrl(px) });
  }).catch((e) => {
    proxyJobs.delete(px);
    send('project:error', { message: `Preview proxy for ${m.name || m.path} failed: ${e.message.slice(0, 300)}` });
  });
  proxyJobs.set(px, job);
}

function closeProject() {
  for (const w of state.watchers) { try { w.close(); } catch (_) { /* ignore */ } }
  state.watchers = [];
  if (state.dir) fs.unwatchFile(P.internalDir(state.dir, 'activity.jsonl'));
  state.dir = null;
}

function openProject(dir) {
  closeProject();
  dir = P.findProject(dir);
  state.dir = dir;
  remember(P.readRaw(dir));
  config.recent = [dir, ...config.recent.filter((d) => d !== dir)].slice(0, 10);
  saveConfig();
  watchProject(dir);
  if (win) win.setTitle(`colab-studio — ${path.basename(dir)}`);
  const p = P.load(dir);
  send('project:opened', { ...payload(p), log: P.readLog(dir, 100) });
  for (const t of ptys.values()) t.dirty = true;
  return payload(p);
}

let changeTimer = null;
function onProjectFileEvent() {
  clearTimeout(changeTimer);
  changeTimer = setTimeout(checkProjectFile, 60);
}

function checkProjectFile() {
  const dir = state.dir;
  if (!dir) return;
  let text;
  try { text = P.readRaw(dir); } catch (_) { return; } // mid-rename
  if (text === state.lastText) return;
  let project;
  try { project = P.normalize(JSON.parse(text)); } catch (e) {
    send('project:error', { message: `project.json is invalid: ${e.message}. Keeping last good version in the GUI.` });
    return;
  }
  const nonce = nonceOf(text);
  let source, summary;
  if (nonce && nonce !== state.lastNonce) {
    source = project.meta.lastWriter.source;
    summary = project.meta.lastWriter.op;
  } else {
    // Content changed without going through the op layer: a direct edit.
    source = 'agent-direct';
    summary = 'edited project.json directly';
    try {
      P.recordExternal(dir, state.lastText);
      P.appendLog(dir, { at: new Date().toISOString(), source, op: 'direct_edit', summary });
    } catch (_) { /* best effort */ }
  }
  remember(text);
  send('project:changed', { ...payload(project), source, summary });
}

function watchProject(dir) {
  const w1 = fs.watch(dir, (ev, file) => {
    if (file === 'project.json') onProjectFileEvent();
  });
  state.watchers.push(w1);
  for (const sub of ['media', 'luts']) {
    const d = path.join(dir, sub);
    fs.mkdirSync(d, { recursive: true });
    state.watchers.push(fs.watch(d, (ev, file) => {
      if (!file || file.startsWith('.')) return;
      if (sub === 'luts') send('luts:changed', P.listLuts(dir));
      else queueAutoImport(path.join(d, file));
    }));
  }
  // Activity log (covers CLI exports and anything else that logs without editing)
  const logFile = P.internalDir(dir, 'activity.jsonl');
  try { state.logSize = fs.statSync(logFile).size; } catch (_) { state.logSize = 0; }
  fs.watchFile(logFile, { interval: 400 }, (cur) => {
    if (cur.size <= state.logSize) { state.logSize = cur.size; return; }
    const fd = fs.openSync(logFile, 'r');
    const buf = Buffer.alloc(cur.size - state.logSize);
    fs.readSync(fd, buf, 0, buf.length, state.logSize);
    fs.closeSync(fd);
    state.logSize = cur.size;
    const entries = buf.toString().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    if (entries.length) send('log:append', entries);
  });
}

/** Files that appear in media/ (rendered by an agent, dropped from Finder…) are imported once they stop growing. */
function queueAutoImport(abs) {
  const ext = path.extname(abs).toLowerCase();
  if (!P.VIDEO_EXT.has(ext) && !P.AUDIO_EXT.has(ext)) return;
  if (state.pending.has(abs)) return;
  let lastSize = -1;
  const tick = () => {
    if (!state.dir || !fs.existsSync(abs)) { state.pending.delete(abs); return; }
    const size = fs.statSync(abs).size;
    if (size !== lastSize || size === 0) { lastSize = size; state.pending.set(abs, setTimeout(tick, 1200)); return; }
    state.pending.delete(abs);
    try {
      const p = P.load(state.dir);
      if (p.media.some((m) => P.resolveMediaPath(state.dir, m.path) === abs)) return;
      P.probe(abs); // throws if not decodable yet / not media
      applyOp('import_media', { path: abs, keepSettings: p.media.length > 0 }, 'auto-import');
    } catch (_) { /* not a finished media file; ignore */ }
  };
  state.pending.set(abs, setTimeout(tick, 800));
}

function applyOp(op, args, source) {
  if (!state.dir) throw new Error('No project open');
  const { project, result } = P.commit(state.dir, source || 'gui', op, args);
  remember(P.readRaw(state.dir));
  const pl = payload(project);
  if (source && source !== 'gui') send('project:changed', { ...pl, source, summary: op });
  return { ...pl, result };
}

// ------------------------------------------------------------ IPC

function handle(ch, fn) {
  ipcMain.handle(ch, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (e) { return { ok: false, error: e.message }; }
  });
}

function registerIpc() {
  handle('app:info', () => ({ recent: config.recent, launchers: config.launchers, dir: state.dir, appRoot: APP_ROOT }));

  handle('project:new', async () => {
    const r = await dialog.showSaveDialog(win, {
      title: 'New colab-studio project', buttonLabel: 'Create',
      defaultPath: path.join(app.getPath('videos'), 'Untitled.colab'),
    });
    if (r.canceled || !r.filePath) return null;
    const dir = r.filePath.endsWith('.colab') ? r.filePath : `${r.filePath}.colab`;
    P.createProject(dir, { source: 'gui' });
    return openProject(dir);
  });

  handle('project:open', async (dir) => {
    if (!dir) {
      const r = await dialog.showOpenDialog(win, { title: 'Open project folder', properties: ['openDirectory'], defaultPath: app.getPath('videos') });
      if (r.canceled || !r.filePaths[0]) return null;
      dir = r.filePaths[0];
    }
    return openProject(dir);
  });

  handle('project:current', () => {
    if (!state.dir) return null;
    return { ...payload(P.load(state.dir)), log: P.readLog(state.dir, 100) };
  });

  handle('project:op', (op, args) => applyOp(op, args, 'gui'));

  handle('project:undo', (which) => {
    const { project } = P.undoRedo(state.dir, 'gui', which === 'redo' ? 'redo' : 'undo');
    remember(P.readRaw(state.dir));
    return payload(project);
  });

  handle('media:import', async () => {
    if (!state.dir) throw new Error('Open a project first');
    const r = await dialog.showOpenDialog(win, {
      title: 'Import media', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Media', extensions: [...P.VIDEO_EXT, ...P.AUDIO_EXT].map((e) => e.slice(1)) }, { name: 'All', extensions: ['*'] }],
    });
    if (r.canceled) return null;
    let last = null;
    for (const f of r.filePaths) last = applyOp('import_media', { path: f }, 'gui');
    return last;
  });

  handle('media:importPaths', (paths) => {
    let last = null;
    for (const f of paths) last = applyOp('import_media', { path: f }, 'gui');
    return last;
  });

  handle('lut:read', (ref) => {
    const abs = P.resolveLutPath(state.dir, ref);
    return fs.readFileSync(abs, 'utf8');
  });

  handle('lut:import', async () => {
    if (!state.dir) throw new Error('Open a project first');
    const r = await dialog.showOpenDialog(win, { title: 'Import LUT (.cube)', properties: ['openFile', 'multiSelections'], filters: [{ name: '3D LUT', extensions: ['cube'] }] });
    if (r.canceled) return null;
    const refs = [];
    for (const f of r.filePaths) {
      const dest = path.join(state.dir, 'luts', path.basename(f));
      fs.copyFileSync(f, dest);
      refs.push(`luts/${path.basename(f)}`);
    }
    return { luts: P.listLuts(state.dir), refs };
  });

  handle('export:start', async (opts) => {
    if (state.exportJob) throw new Error('An export is already running');
    const p = P.load(state.dir);
    const ext = opts.codec === 'prores' ? 'mov' : 'mp4';
    const r = await dialog.showSaveDialog(win, {
      title: 'Export', defaultPath: path.join(state.dir, 'exports', `${p.name.replace(/[^\w.-]+/g, '_')}.${ext}`),
    });
    if (r.canceled || !r.filePath) return null;
    const job = R.run(state.dir, p, { out: r.filePath, codec: opts.codec, bitrate: opts.bitrate || undefined }, (f) => send('export:progress', f));
    state.exportJob = job;
    job.promise.then((out) => {
      P.appendLog(state.dir, { at: new Date().toISOString(), source: 'gui', op: 'export', summary: `export ${out}` });
      send('export:done', { out });
    }).catch((e) => send('export:done', { error: e.message })).finally(() => { state.exportJob = null; });
    return { out: r.filePath };
  });

  handle('export:cancel', () => { if (state.exportJob) state.exportJob.cancel(); });

  // Runs the CLI (same op layer) under Electron's bundled node.
  handle('cli:run', (args) => new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(BIN_DIR, 'colab.js'), ...args], {
      cwd: state.dir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', COLAB_PROJECT: state.dir, COLAB_SOURCE: 'gui' }, maxBuffer: 8 << 20,
    }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
  }));

  handle('shell:reveal', (p) => shell.showItemInFolder(p || state.dir));

  // ---------------- terminal
  handle('pty:spawn', ({ cols, rows, command }) => {
    const pty = require('node-pty');
    const id = crypto.randomBytes(4).toString('hex');
    const sh = process.env.SHELL || '/bin/zsh';
    const env = {
      ...process.env,
      COLAB_PROJECT: state.dir || '',
      COLAB_SOURCE: 'cli',
      COLAB_STUDIO: APP_ROOT,
      PATH: `${BIN_DIR}:${process.env.PATH || '/usr/bin:/bin'}`,
      TERM: 'xterm-256color', COLORTERM: 'truecolor',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const term = pty.spawn(sh, ['-l'], { name: 'xterm-256color', cols: cols || 100, rows: rows || 30, cwd: state.dir || app.getPath('videos'), env });
    term.onData((d) => send('pty:data', { id, data: d }));
    term.onExit(({ exitCode }) => { ptys.delete(id); send('pty:exit', { id, exitCode }); });
    ptys.set(id, term);
    if (command) setTimeout(() => term.write(`${command}\r`), 350);
    return { id, cwd: state.dir };
  });
  ipcMain.on('pty:write', (_e, { id, data }) => { const t = ptys.get(id); if (t) t.write(data); });
  ipcMain.on('pty:resize', (_e, { id, cols, rows }) => { const t = ptys.get(id); if (t && cols > 0 && rows > 0) t.resize(cols, rows); });
  handle('pty:kill', (id) => { const t = ptys.get(id); if (t) t.kill(); ptys.delete(id); });
}

// ------------------------------------------------------------ app

function createWindow() {
  win = new BrowserWindow({
    width: 1600, height: 1000, minWidth: 1100, minHeight: 700,
    backgroundColor: '#14161a', title: 'colab-studio',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(APP_ROOT, 'src', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.COLAB_DEBUG) {
    win.webContents.on('console-message', (_e, level, message, line, src) => console.log(`[renderer:${level}] ${message} (${path.basename(src || '')}:${line})`));
  }
  // Dev aid: COLAB_CAPTURE=/tmp/shot.png [COLAB_CAPTURE_DELAY=ms] [COLAB_CAPTURE_QUIT=1]
  if (process.env.COLAB_CAPTURE) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      win.show(); win.focus();
      await new Promise((r) => setTimeout(r, 800));
      if (process.env.COLAB_CAPTURE_JS) {
        const r = await win.webContents.executeJavaScript(`(async () => { ${process.env.COLAB_CAPTURE_JS} })()`, true).catch((e) => `JS error: ${e.message}`);
        console.log(`JS ${JSON.stringify(r)}`);
        await new Promise((res) => setTimeout(res, +(process.env.COLAB_CAPTURE_JS_WAIT || 1500)));
      }
      if (process.env.COLAB_CAPTURE_STATE) {
        const st = await win.webContents.executeJavaScript(`JSON.stringify({
          activity: [...document.querySelectorAll('#activity .log')].slice(0, 5).map((e) => e.textContent),
          toasts: [...document.querySelectorAll('.toast')].map((e) => e.textContent),
          hint: document.getElementById('empty-hint').hidden ? null : document.getElementById('empty-hint').textContent,
          time: document.getElementById('timecode').textContent,
          clips: [...document.querySelectorAll('.clip')].map((e) => e.dataset.id + ':' + e.querySelector('.tags').textContent),
          urls: Studio.S.urls, proxying: [...Studio.S.proxying], vt: document.querySelector('video').currentTime, rs: document.querySelector('video').readyState,
        })`);
        console.log(`STATE ${st}`);
      }
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.COLAB_CAPTURE, img.toPNG());
      console.log(`captured ${process.env.COLAB_CAPTURE}`);
      if (process.env.COLAB_CAPTURE_QUIT) app.quit();
    }, +(process.env.COLAB_CAPTURE_DELAY || 4000)));
  }
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [
      { label: 'New Project…', accelerator: 'CmdOrCtrl+N', click: () => send('menu', 'new') },
      { label: 'Open Project…', accelerator: 'CmdOrCtrl+O', click: () => send('menu', 'open') },
      { label: 'Import Media…', accelerator: 'CmdOrCtrl+I', click: () => send('menu', 'import') },
      { label: 'Export…', accelerator: 'CmdOrCtrl+E', click: () => send('menu', 'export') },
      { type: 'separator' },
      { label: 'Reveal Project in Finder', click: () => state.dir && shell.openPath(state.dir) },
      isMac ? { role: 'close' } : { role: 'quit' },
    ] },
    { label: 'Edit', submenu: [
      { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: () => send('menu', 'undo') },
      { label: 'Redo', accelerator: 'Shift+CmdOrCtrl+Z', click: () => send('menu', 'redo') },
      { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
    ] },
    { label: 'View', submenu: [
      { label: 'Toggle Terminal', accelerator: 'CmdOrCtrl+J', click: () => send('menu', 'terminal') },
      { type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }, { role: 'togglefullscreen' },
    ] },
    { role: 'windowMenu' },
  ]));
}

app.whenReady().then(() => {
  loadConfig();
  protocol.handle('media', handleMedia);
  registerIpc();
  buildMenu();
  createWindow();
  const argDir = process.argv.slice(1).find((a) => !a.startsWith('-') && a !== '.' && fs.existsSync(path.join(path.resolve(a), 'project.json')));
  win.webContents.once('did-finish-load', () => {
    const target = argDir ? path.resolve(argDir) : config.recent.find((d) => fs.existsSync(path.join(d, 'project.json')));
    if (target) { try { openProject(target); } catch (e) { send('project:error', { message: e.message }); } }
  });
});

app.on('window-all-closed', () => {
  for (const t of ptys.values()) { try { t.kill(); } catch (_) { /* ignore */ } }
  if (state.exportJob) state.exportJob.cancel();
  app.quit();
});
