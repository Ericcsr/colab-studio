# colab-studio (developing the app itself)

Electron + plain JS (no bundler). Read README.md "How it works" first.

- All edits must go through `OPS` in `src/core/project.js` (used by both GUI and CLI). Add new edit
  features as an op, then expose them in `bin/colab.js` and in the GUI. Document them in
  `templates/PROJECT_AGENTS.md`, because that file becomes CLAUDE.md/AGENTS.md in every new project.
- Color math lives only in `src/core/grade.js` (UMD; loaded by Node and the renderer). Never duplicate
  it in the shader beyond LUT sampling + vignette, or preview and export will drift.
- The renderer is sandboxed (contextIsolation, no node). New capabilities = IPC handler in
  `src/main/main.js` + bridge in `src/main/preload.js`.
- No network listeners. Media is served via the `media://` protocol restricted to the open project.
- Verify: `npm test`; UI smoke via `COLAB_CAPTURE=/tmp/s.png COLAB_CAPTURE_QUIT=1 COLAB_CAPTURE_STATE=1 ./node_modules/.bin/electron . <project>`.
