'use strict';
/*
 * Embedded terminals (xterm.js <-> node-pty in main). Each tab is a login
 * shell in the project folder with `colab` on PATH and COLAB_PROJECT set,
 * so Claude Code / Cursor / any agent can drive the project.
 */
window.Terms = (() => {
  const { el } = Studio;
  const tabs = new Map(); // id -> {term, fit, pane, tab, title}
  let active = null, bodyEl, listEl;

  const THEME = {
    background: '#0f1114', foreground: '#d7dbe2', cursor: '#f0a35e', selectionBackground: '#3a4250',
    black: '#1b1e24', brightBlack: '#5c6370', red: '#e06c75', green: '#98c379', yellow: '#e5c07b', blue: '#61afef',
    magenta: '#c678dd', cyan: '#56b6c2', white: '#d7dbe2', brightWhite: '#ffffff',
  };

  function init(launchers) {
    bodyEl = document.getElementById('term-body');
    listEl = document.getElementById('tab-list');
    const box = document.getElementById('launchers');
    for (const l of launchers || []) {
      box.append(el('button', { title: `Open a new tab and run: ${l.cmd}`, onclick: () => open(l.name, l.cmd) }, `▶ ${l.name}`));
    }
    bodyEl.append(el('div', { class: 'term-empty' }, 'Open a shell or launch an agent. The terminal starts in the project folder; agents read CLAUDE.md / AGENTS.md there and can use the `colab` command.'));
    window.api.onPtyData(({ id, data }) => { const t = tabs.get(id); if (t) t.term.write(data); });
    window.api.onPtyExit(({ id }) => {
      const t = tabs.get(id);
      if (t) { t.term.write('\r\n\x1b[2m[process exited — close this tab or press any key to restart a shell]\x1b[0m\r\n'); t.exited = true; }
    });
    new ResizeObserver(() => fitActive()).observe(bodyEl);

    // resize handle
    const handle = document.getElementById('term-resize');
    handle.addEventListener('pointerdown', (e) => {
      const startY = e.clientY;
      const startH = document.getElementById('terminal-wrap').getBoundingClientRect().height;
      const mv = (ev) => {
        const h = Math.max(120, Math.min(window.innerHeight - 420, startH - (ev.clientY - startY)));
        document.documentElement.style.setProperty('--term-h', `${h}px`);
      };
      const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); fitActive(); };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
    });
  }

  async function open(title, command) {
    if (!Studio.S.dir) { Studio.toast('Open a project first so the terminal starts in it', 'error'); return; }
    document.body.classList.remove('term-hidden');
    const empty = bodyEl.querySelector('.term-empty');
    if (empty) empty.remove();
    const term = new Terminal({ fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12.5, theme: THEME, cursorBlink: true, allowProposedApi: true, scrollback: 10000, macOptionIsMeta: true });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    const pane = el('div', { class: 'term-pane' });
    bodyEl.append(pane);
    term.open(pane);
    pane.classList.add('active');
    try { fit.fit(); } catch (_) { /* hidden */ }
    const { id } = await window.api.ptySpawn({ cols: term.cols, rows: term.rows, command });
    const tab = el('div', { class: 'tab', onclick: () => activate(id) }, el('span', {}, title),
      el('span', { class: 'x', title: 'Close', onclick: (e) => { e.stopPropagation(); close(id); } }, '×'));
    listEl.append(tab);
    const rec = { term, fit, pane, tab, title, command };
    tabs.set(id, rec);
    term.onData((d) => {
      if (rec.exited) { close(id); open('Shell'); return; }
      window.api.ptyWrite(id, d);
    });
    term.onResize(({ cols, rows }) => window.api.ptyResize(id, cols, rows));
    // Let app shortcuts work only when terminal is not focused: stop propagation of keydown
    term.attachCustomKeyEventHandler((e) => {
      if (e.metaKey && ['j', 'e', 'o', 'n', 'i'].includes(e.key.toLowerCase())) return false; // leave to menu
      return true;
    });
    activate(id);
    return id;
  }

  function activate(id) {
    active = id;
    for (const [k, t] of tabs) {
      t.pane.classList.toggle('active', k === id);
      t.tab.classList.toggle('active', k === id);
    }
    const t = tabs.get(id);
    if (t) { fitActive(); t.term.focus(); }
  }

  function fitActive() {
    const t = tabs.get(active);
    if (t && t.pane.offsetParent) { try { t.fit.fit(); } catch (_) { /* ignore */ } }
  }

  function close(id) {
    const t = tabs.get(id);
    if (!t) return;
    window.api.ptyKill(id).catch(() => {});
    t.term.dispose(); t.pane.remove(); t.tab.remove();
    tabs.delete(id);
    if (active === id) { const next = [...tabs.keys()].pop(); if (next) activate(next); else active = null; }
  }

  function closeAll() { for (const id of [...tabs.keys()]) close(id); }

  function toggle() {
    document.body.classList.toggle('term-hidden');
    setTimeout(fitActive, 50);
  }

  function hasFocus() { return !!(document.activeElement && document.activeElement.closest('#terminal-wrap')); }

  return { init, open, close, closeAll, toggle, hasFocus, count: () => tabs.size };
})();
