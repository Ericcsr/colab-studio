# colab-studio project: {{NAME}}

You are working inside a **colab-studio** video project. A GUI (colab-studio)
is usually open on this folder and **live-reloads every change you make**, so
the user sees your edits immediately. Prefer small, verifiable steps.

## Folder layout

| Path | Purpose |
|---|---|
| `project.json` | The edit decision list (timeline, grades, audio). Source of truth. |
| `media/` | Put new/derived media here. Files dropped here are auto-imported into the GUI bin. |
| `luts/` | Project `.cube` LUTs (3D). Shown in the GUI LUT dropdown as `luts/<file>`. |
| `exports/` | Rendered outputs. |
| `.colab/` | Internal (history, cache, activity log). Do not edit. |

## Three ways to edit (pick the simplest that works)

### 1. Use colab-studio functions (preferred)
The `colab` CLI is on PATH in the studio terminal (otherwise
`node {{APP_ROOT}}/bin/colab.js`). It goes through the same operation layer
as the GUI, with locking + undo. Run `colab help` for everything. Key commands:

```bash
colab info                       # timeline overview (clip ids, times, grades)
colab import media/foo.mp4       # add media -> prints media id
colab add <mediaId> --in 2 --out 8          # append video clip
colab trim <clip> --in 3.5 --out 9          # source in/out (seconds)
colab move <clip> --index 0                  # reorder (video track is magnetic)
colab split <clip> --time 12.0               # split at timeline time
colab grade all --contrast 20 --temperature 25 --saturation 10 --vignette 30
colab lut '#1' builtin:Warm_Drama.cube --intensity 0.7
colab audio music.mp3 --track 1 --start 0 --volume 0.6
colab frame 5.0 /tmp/look.jpg    # render ONE graded frame; look at it before exporting
colab export exports/final.mp4 --codec hevc
colab undo                       # undo works for every source (GUI, CLI, direct edits)
```

Clip selectors: a clip id (`c1a2b3`), `#N` (Nth video clip, 1-based), or `all`.

### 2. Improvise with your own tools, then hand the result to the project
For things colab doesn't do natively (stabilization, speed ramps, denoise,
generated LUTs, titles, AI upscaling…):

* **Derived media:** render with ffmpeg (or anything) into `media/`, then
  `colab import` it (or just wait — the GUI auto-imports new files in `media/`),
  and swap it in, e.g. `colab op relink_media '{"mediaId":"m…","path":"media/new.mp4"}'`.
* **Custom LUTs:** write a valid `.cube` (LUT_3D_SIZE N, r varies fastest)
  into `luts/` and apply it with `colab lut`.
* **Export-only ffmpeg filters:** `colab filter <clip> "hqdn3d=2:1:2:3"`. These
  are not shown in the live preview; run `colab bake <clip>` to render the
  filter into a new media file so the GUI preview reflects it. Filters must
  not change clip duration.

### 3. Edit project.json directly
Allowed and detected by the GUI (shown as *agent-direct* in the activity log,
and undoable). Rules:
* Keep it valid JSON. Write atomically if you can (write temp file, then rename).
* Don't change `meta` (the GUI uses it to tell who edited).
* Times are seconds; `in`/`out` are positions in the **source** media.
* Video track `video[]` plays back-to-back in array order.
* `audio` is exactly 3 arrays (tracks A1–A3); each clip has `start` (timeline seconds).
* Grade ranges: exposure −3..3 (stops); temperature, tint, contrast, highlights,
  shadows, saturation, vibrance −100..100; vignette 0..100.
* `lut.file`: `builtin:<file>.cube`, `luts/<file>.cube`, or an absolute path; `lut.intensity` 0..1.

## Schema sketch

```json
{
  "schema": "colab-studio/1",
  "name": "{{NAME}}",
  "settings": { "width": 3840, "height": 2160, "fps": "60000/1001" },
  "media": [{ "id": "m1a2b3", "path": "media/a.mp4", "kind": "video", "duration": 23.87,
              "width": 3840, "height": 2160, "fps": "60000/1001", "hasAudio": false }],
  "video": [{ "id": "c4d5e6", "mediaId": "m1a2b3", "in": 0, "out": 10, "volume": 1,
              "grade": { "exposure": 0, "temperature": 20, "tint": 0, "contrast": 15,
                         "highlights": -10, "shadows": -15, "saturation": 5,
                         "vibrance": 0, "vignette": 25 },
              "lut": { "file": null, "intensity": 1 }, "customFilter": "" }],
  "audio": [[{ "id": "a7f8a9", "mediaId": "m…", "start": 0, "in": 0, "out": 30, "volume": 0.8 }], [], []],
  "meta": { "rev": 7, "lastWriter": { "source": "gui", "op": "set_grade" } }
}
```

## Good habits
* Run `colab info` first, and again after edits to confirm.
* Use `colab frame <t> <file.jpg>` and inspect the image to judge a grade.
* Never overwrite or delete the user's original media; write new files to `media/`.
* Keep output resolution/fps the project's (`settings`) unless asked otherwise.
