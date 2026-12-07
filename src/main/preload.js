'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(ch, ...args) {
  const r = await ipcRenderer.invoke(ch, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

const on = (ch) => (fn) => {
  const h = (_e, v) => fn(v);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('api', {
  info: () => call('app:info'),
  newProject: () => call('project:new'),
  openProject: (dir) => call('project:open', dir),
  current: () => call('project:current'),
  op: (op, args) => call('project:op', op, args),
  undo: () => call('project:undo', 'undo'),
  redo: () => call('project:undo', 'redo'),
  importMedia: () => call('media:import'),
  importPaths: (paths) => call('media:importPaths', paths),
  pathForFile: (file) => webUtils.getPathForFile(file),
  readLut: (ref) => call('lut:read', ref),
  importLut: () => call('lut:import'),
  exportStart: (opts) => call('export:start', opts),
  exportCancel: () => call('export:cancel'),
  cli: (args) => call('cli:run', args),
  reveal: (p) => call('shell:reveal', p),
  ptySpawn: (opts) => call('pty:spawn', opts),
  ptyWrite: (id, data) => ipcRenderer.send('pty:write', { id, data }),
  ptyResize: (id, cols, rows) => ipcRenderer.send('pty:resize', { id, cols, rows }),
  ptyKill: (id) => call('pty:kill', id),
  onOpened: on('project:opened'),
  onChanged: on('project:changed'),
  onError: on('project:error'),
  onLuts: on('luts:changed'),
  onLog: on('log:append'),
  onProxy: on('media:proxy'),
  onExportProgress: on('export:progress'),
  onExportDone: on('export:done'),
  onPtyData: on('pty:data'),
  onPtyExit: on('pty:exit'),
  onMenu: on('menu'),
});
