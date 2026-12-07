# colab-studio

A desktop video color-grading and editing studio where **you, the CLI, and coding agents edit the same project at the same time.**
Changes from any source show up in the GUI right away.

- **Color:** exposure, contrast, highlights, shadows, temperature, tint, saturation, vibrance, vignette
- **LUTs:** any 3D `.cube`, with an intensity control. Six built-in looks (Warm Drama, Teal Orange, Golden Hour, Bleach Bypass, Mono Film, Cool Night)
- **Editing:** trim (drag the clip edges), move/reorder (drag), split (S), delete, and stitching clips back to back on V1
- **Audio:** the clips' own audio plus **3 audio tracks** (A1–A3) with free placement and per-clip volume
- **Terminal:** built-in terminal tabs with one-click **Claude Code** / **Cursor Agent** / shell, opened in the project folder with `colab` on PATH
- **Export:** HEVC 10-bit (hardware), H.264, ProRes 422 HQ, x264. Resolution and fps follow the project, which matches your first imported video.

## Run

```bash
cd ~/Movies/colab-studio
npm install        # first time only
npm start          # or: bin/colab-studio path/to/Project.colab
```

Needs `ffmpeg`/`ffprobe` on PATH (Homebrew). macOS, Apple Silicon or Intel.

## Three-way editing

Every project is a folder (`Name.colab/`):

```
project.json   timeline / grades / audio  (source of truth, human/agent-readable)
CLAUDE.md, AGENTS.md   instructions agents read automatically
media/         new media dropped/rendered here is auto-imported
luts/          project LUTs (show up in the LUT menu)
exports/       renders
.colab/        history (undo), cache (proxies, baked LUTs), activity log
```

| Source | How | Shown in activity log as |
|---|---|---|
| **GUI** | sliders, timeline drag, inspector | `GUI` |
| **Agent / you via colab-studio functions** | `colab …` in the terminal (same op layer as the GUI) | `CLI` |
| **Agent improvises** | edits `project.json` directly, renders files into `media/`, writes `.cube` files into `luts/`, sets an ffmpeg `customFilter` and `colab bake`s it | `AGENT` / `AUTO` |

The Electron main process watches the project folder. When it sees a change it tells
CLI writes (they carry a fresh `meta.lastWriter.nonce`) apart from direct file edits,
reloads, and flashes the affected clips. **Undo/redo covers all three sources**
(`⌘Z` in the GUI or `colab undo`).

### Try it

Open a terminal tab in the app (**+ Shell**) and run:

```bash
colab info
colab grade all --temperature 30 --contrast 20 --vignette 35
colab lut '#1' builtin:Golden_Hour.cube --intensity 0.6
colab frame 3 /tmp/look.jpg     # one graded still, handy for agents to check a look
```

Or click **▶ Claude Code** and ask something like *"make the 2nd clip moodier and add music.mp3 on A1 at 20% volume."*

## CLI reference

`colab help` prints everything. Clip selectors are an id, `#N` (1-based), or `all`.

```
new info import add trim move split remove grade reset copy-grade lut luts
filter bake volume audio settings frame export undo redo log ops op
```

`colab op <name> '<json>'` runs any low-level op (`colab ops` lists them).

## How it works

- `src/core/grade.js` is the single color function. A clip's look (user LUT mixed by intensity → primaries)
  is **baked into one 33³ LUT**. The GUI uploads it as a WebGL 3D texture and the export writes it as a
  `.cube` for ffmpeg `lut3d`, so the preview and the final render use exactly the same math. The vignette uses
  the same curve in the shader and in a cached overlay mask.
- `src/core/project.js` holds the schema, normalization (so hand-edited JSON keeps working), the op registry,
  file locking, atomic writes, undo snapshots, and the activity log.
- `src/core/render.js` builds the ffmpeg filtergraph (per-clip trim, scale/pad, LUT, vignette, concat, and
  a 3-track `amix`). It also builds the preview proxies: H.264 ≤1920 px, used only for playback, because Chromium
  can't decode many camera formats such as 10-bit HEVC. Export always uses the originals.
- `src/main/` is the Electron main process: the IPC layer, folder watcher, `media://` file protocol (it serves only
  this project's files, with no network listener), and node-pty terminals.
- `src/renderer/` is the UI: plain JS with no build step, plus xterm.js.

## Dev

```bash
npm test                 # core tests (grade math, ops, undo, real ffmpeg export)
npm run make-luts        # regenerate built-in LUTs
COLAB_DEBUG=1 npm start  # pipe renderer console to stdout
# headless screenshot/smoke: COLAB_CAPTURE=/tmp/s.png COLAB_CAPTURE_QUIT=1 [COLAB_CAPTURE_JS='…'] npm start -- <project>
```

## Limits (v0.1)

- One video track (V1), which is magnetic. There are no transitions or titles yet; agents can bake those into media.
- Preview volume is capped at 100%. Export applies up to 200%.
- `customFilter` shows up only in the export until you **Bake** it.
