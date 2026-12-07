'use strict';
/*
 * WebGL2 viewer. Draws the current video frame letterboxed into the project
 * frame, through the clip's baked 3D LUT (same ColabGrade.buildLut used for
 * export) and the same vignette curve.
 */
window.Viewer = (() => {
  const { S } = Studio;
  let gl, prog, vidTex, lutTex, canvas, video;
  let lutKey = null, vignette = 0, hasFrame = false;
  const U = {};

  const VS = `#version 300 es
  in vec2 p; out vec2 uv;
  void main(){ uv = vec2(p.x*.5+.5, .5-p.y*.5); gl_Position = vec4(p,0,1); }`;

  const FS = `#version 300 es
  precision highp float; precision highp sampler3D;
  uniform sampler2D uVideo; uniform sampler3D uLut;
  uniform float uLutSize, uVig; uniform vec4 uRect; uniform bool uBypass, uHas;
  in vec2 uv; out vec4 o;
  void main(){
    vec3 c = vec3(0.);
    if (uHas && uv.x>=uRect.x && uv.x<=uRect.z && uv.y>=uRect.y && uv.y<=uRect.w) {
      vec2 t = (uv-uRect.xy)/(uRect.zw-uRect.xy);
      c = texture(uVideo, t).rgb;
    }
    if (!uBypass) {
      vec3 s = (clamp(c,0.,1.)*(uLutSize-1.)+.5)/uLutSize;
      c = texture(uLut, s).rgb;
      float dx=(uv.x-.5)*2., dy=(uv.y-.5)*2.;
      float d = sqrt(dx*dx+dy*dy)/1.41421356;
      float k = clamp((d-.35)/.65,0.,1.);
      c *= 1. - uVig/100.*.85*k*k*(3.-2.*k);
    }
    o = vec4(c,1.);
  }`;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  function init(c, v) {
    canvas = c; video = v;
    gl = canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 not available');
    prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    for (const n of ['uVideo', 'uLut', 'uLutSize', 'uVig', 'uRect', 'uBypass', 'uHas']) U[n] = gl.getUniformLocation(prog, n);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    vidTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, vidTex);
    for (const [k, v2] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

    lutTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, lutTex);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, k, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    uploadLut(ColabGrade.buildLut({}, null, 0, 2));

    gl.uniform1i(U.uVideo, 0);
    gl.uniform1i(U.uLut, 1);
    new ResizeObserver(resize).observe(canvas.parentElement);
    resize();
  }

  function uploadLut(lut) {
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, lutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, lut.size, lut.size, lut.size, 0, gl.RGB, gl.FLOAT, lut.data);
    gl.uniform1f(U.uLutSize, lut.size);
  }

  /** Fit the canvas into the stage at the project aspect ratio. */
  function resize() {
    if (!canvas) return;
    const stage = canvas.parentElement;
    const p = S.project;
    const W = p ? p.settings.width : 16, H = p ? p.settings.height : 9;
    const pad = document.fullscreenElement ? 0 : 16; // edge-to-edge in full screen
    const sw = stage.clientWidth - pad, sh = stage.clientHeight - pad;
    const scale = Math.min(sw / W, sh / H);
    const cw = Math.max(2, Math.floor(W * scale)), ch = Math.max(2, Math.floor(H * scale));
    canvas.style.width = `${cw}px`; canvas.style.height = `${ch}px`;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.min(W, Math.round(cw * dpr));
    canvas.height = Math.min(H, Math.round(ch * dpr));
    draw();
  }

  /** Configure look for a clip (null = identity). Async because of LUT loading. */
  async function setLook(clip) {
    const g = clip ? clip.grade : ColabGrade.DEFAULT_GRADE;
    const lut = clip && clip.lut && clip.lut.file && clip.lut.intensity > 0 ? clip.lut : null;
    vignette = g.vignette || 0;
    const key = JSON.stringify([g, lut]);
    if (key === lutKey) return;
    lutKey = key;
    let user = null;
    if (lut) {
      user = await Studio.getLut(lut.file);
      if (user && user.error) { Studio.toast(`LUT ${lut.file}: ${user.error}`, 'error'); user = null; }
    }
    if (key !== lutKey) return; // superseded while loading
    uploadLut(ColabGrade.buildLut(g, user, lut ? lut.intensity : 0, ColabGrade.LUT_SIZE));
    draw();
  }

  function uploadFrame() {
    if (!video || video.readyState < 2 || !video.videoWidth) return false;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, vidTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video); } catch (e) { console.warn(e); return false; }
    return true;
  }

  function draw(opts) {
    if (!gl) return;
    const show = !opts || opts.show !== false;
    hasFrame = show && uploadFrame();
    gl.viewport(0, 0, canvas.width, canvas.height);
    // letterbox like ffmpeg scale(decrease)+pad
    let rect = [0, 0, 1, 1];
    if (hasFrame && S.project) {
      const pa = S.project.settings.width / S.project.settings.height;
      const va = video.videoWidth / video.videoHeight;
      if (va > pa) { const h = pa / va; rect = [0, (1 - h) / 2, 1, (1 + h) / 2]; }
      else { const w = va / pa; rect = [(1 - w) / 2, 0, (1 + w) / 2, 1]; }
    }
    gl.uniform4f(U.uRect, ...rect);
    gl.uniform1i(U.uHas, hasFrame ? 1 : 0);
    gl.uniform1i(U.uBypass, S.bypass ? 1 : 0);
    gl.uniform1f(U.uVig, vignette);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  return { init, setLook, draw, resize };
})();
