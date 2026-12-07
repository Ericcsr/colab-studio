'use strict';
/*
 * Timeline playback: one <video> element follows the magnetic V1 track,
 * a pool of <audio> elements follows A1–A3. Frames are drawn through Viewer.
 */
window.Player = (() => {
  const { S, emit } = Studio;
  let video;
  let cur = null;     // current segment {clip,start,end,index}
  let token = 0;      // cancels stale loads
  let raf = 0;
  const pool = new Map(); // audio clip id -> HTMLAudioElement

  function init(v) {
    video = v;
    video.crossOrigin = 'anonymous';
    video.preload = 'auto';
    video.playsInline = true;
    video.addEventListener('seeked', () => { if (!S.playing) Viewer.draw(); });
    // Draw whenever a new frame is actually presented (seeked fires before the frame is uploadable).
    const arm = () => video.requestVideoFrameCallback(() => { Viewer.draw(); arm(); });
    arm();
    video.addEventListener('loadeddata', () => { if (!S.playing) Viewer.draw(); });
    video.addEventListener('error', () => {
      const m = cur && Studio.media(cur.clip.mediaId);
      if (m) Studio.toast(`Cannot decode ${m.name || m.path} for preview (export still works)`, 'error', 5000);
    });
  }

  function segAt(t) {
    const tl = Studio.timeline();
    if (!tl.length) return null;
    for (const s of tl) if (t >= s.start && t < s.end) return s;
    return t >= tl[tl.length - 1].end ? tl[tl.length - 1] : tl[0];
  }

  function waitFor(ev, ms) {
    return new Promise((res) => {
      const t = setTimeout(() => { video.removeEventListener(ev, h); res(false); }, ms || 4000);
      const h = () => { clearTimeout(t); res(true); };
      video.addEventListener(ev, h, { once: true });
    });
  }

  async function load(seg, srcTime) {
    const my = ++token;
    const url = S.urls[seg.clip.mediaId];
    if (!url) { cur = seg; emit('segment'); applyClip(seg.clip); Viewer.draw({ show: false }); return false; }
    if (video.dataset.url !== url) { video.dataset.url = url; video.src = url; }
    if (video.readyState < 1) {
      await waitFor('loadedmetadata', 15000);
      if (my !== token) return false;
    }
    cur = seg;
    emit('segment');
    applyClip(seg.clip);
    if (Math.abs(video.currentTime - srcTime) > 0.0005 || video.readyState < 2) {
      const p = waitFor('seeked');
      video.currentTime = srcTime;
      await p;
    }
    return my === token;
  }

  function applyClip(c) {
    Viewer.setLook(c);
    video.volume = Math.min(1, c.volume);
    video.muted = c.volume === 0;
  }

  async function seek(t, opts) {
    const d = Studio.duration();
    S.time = Math.max(0, Math.min(t, Math.max(0, d - 0.0001)));
    emit('time');
    const seg = segAt(S.time);
    if (!seg) {
      cur = null; video.removeAttribute('src'); delete video.dataset.url; video.load();
      Viewer.setLook(null); Viewer.draw({ show: false }); syncAudio(false);
      return;
    }
    const wasPlaying = S.playing;
    if (wasPlaying && !(opts && opts.keepPlaying)) video.pause();
    const ok = await load(seg, seg.clip.in + (S.time - seg.start));
    if (!ok) return;
    if (wasPlaying && S.playing) { await video.play().catch(() => {}); }
    else Viewer.draw();
    syncAudio(S.playing);
  }

  async function play() {
    if (!S.project || !S.project.video.length) return;
    if (S.time >= Studio.duration() - 0.05) await seek(0);
    S.playing = true; emit('playstate');
    if (!cur) await seek(S.time);
    await video.play().catch((e) => console.warn(e));
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(tick);
  }

  function pause() {
    S.playing = false; emit('playstate');
    video.pause();
    cancelAnimationFrame(raf);
    syncAudio(false);
    Viewer.draw();
  }

  function toggle() { return S.playing ? pause() : play(); }

  let advancing = false;
  async function tick() {
    if (!S.playing) return;
    raf = requestAnimationFrame(tick);
    if (!cur || advancing) return;
    const fps = Studio.fps();
    const c = cur.clip;
    if (video.currentTime >= c.out - 0.5 / fps || video.ended) {
      const tl = Studio.timeline();
      const next = tl[cur.index + 1];
      if (!next) { S.time = cur.end; pause(); emit('time'); return; }
      advancing = true;
      if (next.clip.mediaId === c.mediaId && Math.abs(next.clip.in - video.currentTime) < 0.06) {
        cur = next; applyClip(next.clip);
      } else {
        S.time = next.start;
        await seek(next.start, { keepPlaying: true });
      }
      advancing = false;
      return;
    }
    S.time = cur.start + Math.max(0, video.currentTime - c.in);
    emit('time');
    syncAudio(true);
  }

  function step(dir) {
    if (S.playing) pause();
    seek(S.time + dir / Studio.fps());
  }

  function syncAudio(playing) {
    const live = new Set();
    if (S.project) {
      S.project.audio.forEach((track) => track.forEach((c) => {
        live.add(c.id);
        let a = pool.get(c.id);
        const url = S.urls[c.mediaId];
        if (!a || a.dataset.url !== url) {
          if (a) a.pause();
          a = new Audio(url); a.preload = 'auto'; a.dataset.url = url;
          pool.set(c.id, a);
        }
        const dur = c.out - c.in;
        const inRange = S.time >= c.start && S.time < c.start + dur;
        a.volume = Math.min(1, c.volume);
        if (playing && inRange) {
          const want = c.in + (S.time - c.start);
          if (a.paused) { a.currentTime = want; a.play().catch(() => {}); }
          else if (Math.abs(a.currentTime - want) > 0.2) a.currentTime = want;
        } else if (!a.paused) a.pause();
      }));
    }
    for (const [id, a] of pool) if (!live.has(id)) { a.pause(); pool.delete(id); }
  }

  /** Project changed (any source): keep playhead, reload frame/look if needed. */
  function refresh() {
    const d = Studio.duration();
    if (S.time > d) S.time = Math.max(0, d - 0.0001);
    const seg = segAt(S.time);
    const changed = !seg || !cur || seg.clip.id !== cur.clip.id || seg.clip.in !== cur.clip.in || seg.start !== cur.start
      || S.urls[seg.clip.mediaId] !== video.dataset.url;
    if (changed) {
      if (S.playing) seek(S.time, { keepPlaying: true }); else seek(S.time);
    } else {
      cur = seg;
      applyClip(seg.clip);
      Viewer.draw();
      syncAudio(S.playing);
    }
  }

  /** Live preview of a look while dragging sliders (before commit). */
  function previewClip(clip) { if (cur && clip.id === cur.clip.id) { applyClip(clip); } }

  return { init, seek, play, pause, toggle, step, refresh, previewClip, current: () => cur };
})();
