// Display filters (Machine > Screen > Filter) on WebGL2: the picture as the
// monitor showed it rather than as sharp squares. VideoCanvas uploads each
// frame's cropped raster (undoubled: one texel row per CPC line) and shows
// this renderer's canvas over the page's own, at the same size, so the
// page's canvas, its size and the light pen's coordinates are the same with
// or without a filter.
//
//   scanlines  the dark gap between the beam's lines; the colour is lifted
//              to keep the overall brightness.
//   crt        the CTM644: a beam whose height grows with its brightness
//              (bright lines swell into the gap, dark ones stay thin), a
//              slight horizontal blur, the tube's RGB mask and a faint glow.
//   tv         an RF/composite TV (the GX4000's usual screen): colour
//              smeared much wider than brightness, light scanlines.
//   none       the sharp picture ("sharp bilinear"): Fit scaling with no
//              filter (on a GPU, see VideoCanvas), or phosphor persistence
//              alone.
//
// Persistence: each frame is max(new, previous * decay), kept in two
// ping-pong textures at the raster's size, so light fades over a few frames
// the way the phosphor did (most visible on the GT65 green monitor).
//
// Written from scratch; the beam-width idea is the usual one of CRT
// shaders (Lottes and others).

const VERT = `#version 300 es
out vec2 uv;
void main() {
  // One triangle covering the viewport; uv 0..1 over the picture, y down.
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  uv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FILTER_FRAG = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D src;
uniform vec2 srcSize;   // raster texels (mode 2 pixels x CPC lines)
uniform vec2 outSize;   // device pixels
uniform int mode;       // 0 none, 1 scanlines, 2 crt, 3 tv

vec3 toLin(vec3 c) { return pow(c, vec3(2.2)); }
vec3 toGamma(vec3 c) { return pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2)); }
vec3 texel(vec2 t) { return textureLod(src, (t + 0.5) / srcSize, 0.0).rgb; }

// Nearest-neighbour inside a texel, blended over one device pixel at its
// edges: the same look as the 2D path's Fit scaling.
vec3 sharp(vec2 p) {
  vec2 scale = outSize / srcSize;
  vec2 t = p * srcSize;
  vec2 i = floor(t);
  vec2 d = t - i - 0.5;
  vec2 r = max(0.5 - 0.5 / scale, 0.0);
  vec2 f = (d - clamp(d, -r, r)) * scale + 0.5;
  return textureLod(src, (i + f) / srcSize, 0.0).rgb;
}

// The beam across one CPC line: 1 in the middle, darker to its edges;
// averaged over the device pixel's height so a fractional number of
// device pixels per line doesn't beat into bands.
float scanline(float y, float strength) {
  float lineH = outSize.y / srcSize.y;             // device pixels per CPC line
  strength *= smoothstep(2.0, 3.2, lineH);         // too few pixels: no gaps
  float px = 1.0 / outSize.y;
  float sum = 0.0;
  for (int k = 0; k < 4; k++) {
    float t = fract((y + (float(k) - 1.5) * px * 0.25) * srcSize.y);
    float d = abs(t - 0.5) * 2.0;
    sum += 1.0 - strength * d * d;
  }
  return sum * 0.25;
}

vec3 scanlines() {
  float s = 0.55;
  vec3 c = toLin(sharp(uv)) * scanline(uv.y, s);
  return toGamma(c * (1.0 / (1.0 - s * smoothstep(2.0, 3.2, outSize.y / srcSize.y) / 3.0)));
}

// One CPC line's colour at x: a gaussian over the nearby mode 2 pixels.
vec3 lineAt(float x, float line) {
  float t = x * srcSize.x - 0.5;
  float i = floor(t);
  vec3 sum = vec3(0.0);
  float wsum = 0.0;
  for (int k = -2; k <= 3; k++) {
    float dx = i + float(k) - t;
    float w = exp(-dx * dx / (2.0 * 0.55 * 0.55));
    sum += toLin(texel(vec2(i + float(k), line))) * w;
    wsum += w;
  }
  return sum / wsum;
}

vec3 crt() {
  float ly = uv.y * srcSize.y - 0.5;
  float l0 = floor(ly);
  vec3 c0 = lineAt(uv.x, clamp(l0, 0.0, srcSize.y - 1.0));
  vec3 c1 = lineAt(uv.x, clamp(l0 + 1.0, 0.0, srcSize.y - 1.0));
  float lineH = outSize.y / srcSize.y;
  float px = 1.0 / lineH;                          // one device pixel in lines
  vec3 sum = vec3(0.0);
  for (int k = 0; k < 3; k++) {
    float d = ly - l0 + (float(k) - 1.0) * px / 3.0;
    // Beam height (gaussian sigma, in lines) per channel from its
    // brightness: 0.18 dark (a clear gap) .. 0.30 bright (half-filled gap).
    vec3 s0 = mix(vec3(0.18), vec3(0.30), sqrt(c0));
    vec3 s1 = mix(vec3(0.18), vec3(0.30), sqrt(c1));
    sum += c0 * exp(-d * d / (2.0 * s0 * s0)) + c1 * exp(-(1.0 - d) * (1.0 - d) / (2.0 * s1 * s1));
  }
  vec3 c = sum / 3.0;
  // Few device pixels per line: the beam can't be drawn, show the colour.
  c = mix((c0 * (1.0 - fract(ly)) + c1 * fract(ly)), c, smoothstep(2.0, 3.2, lineH));
  // The tube's RGB stripes, on device pixels, where there are enough of them.
  float maskK = 0.22 * smoothstep(1.6, 2.4, outSize.x / srcSize.x);
  int m = int(mod(gl_FragCoord.x, 3.0));
  vec3 mask = vec3(1.0 - maskK);
  mask[m] = 1.0;
  c *= mask;
  // Glow: a heavily blurred copy (mip level 3) added faintly.
  c += toLin(textureLod(src, uv, 3.0).rgb) * 0.06;
  // A beam averages sigma x sqrt(2 pi) over its line: ~0.75 bright, ~0.45
  // dark. Lift it (bright centres clip a little, as the tube's bloom), and
  // make up for the mask.
  return toGamma(c * 1.3 / (1.0 - maskK * 2.0 / 3.0));
}

const mat3 RGB2YIQ = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
const mat3 YIQ2RGB = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);

vec3 tv() {
  float line = clamp(floor(uv.y * srcSize.y), 0.0, srcSize.y - 1.0);
  float t = uv.x * srcSize.x - 0.5;
  float i = floor(t);
  float y = 0.0, wy = 0.0;
  vec2 iq = vec2(0.0);
  float wc = 0.0;
  for (int k = -8; k <= 9; k++) {
    float dx = i + float(k) - t;
    vec3 yiq = RGB2YIQ * texel(vec2(i + float(k), line));
    float a = exp(-dx * dx / (2.0 * 1.1 * 1.1));   // brightness: ~1 mode 2 pixel
    float b = exp(-dx * dx / (2.0 * 3.5 * 3.5));   // colour: several times wider
    y += yiq.x * a; wy += a;
    iq += yiq.yz * b; wc += b;
  }
  vec3 c = YIQ2RGB * vec3((y / wy - 0.5) * 1.06 + 0.5, iq / wc * 1.12);
  c = toLin(clamp(c, 0.0, 1.0)) * scanline(uv.y, 0.3);
  return toGamma(c * 1.1);
}

void main() {
  vec3 c = mode == 1 ? scanlines() : mode == 2 ? crt() : mode == 3 ? tv() : sharp(uv);
  outColor = vec4(c, 1.0);
}`;

const PERSIST_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D cur;
uniform sampler2D prev;
uniform float decay;
void main() {
  // Texel for texel (texture row 0 = framebuffer row 0: no flip).
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec3 c = texelFetch(cur, at, 0).rgb;
  // The small subtraction lets 8-bit values reach 0 instead of sticking at 1.
  vec3 p = texelFetch(prev, at, 0).rgb * decay - 0.5 / 255.0;
  outColor = vec4(max(c, p), 1.0);
}`;

const MODES = { none: 0, scanlines: 1, crt: 2, tv: 3 };

export class GlRenderer {
  // null when WebGL2 isn't available.
  static create() {
    try {
      const r = new GlRenderer();
      return r.gl ? r : null;
    } catch (e) {
      console.warn('Display filters unavailable:', e.message);
      return null;
    }
  }

  constructor() {
    this.canvas = document.createElement('canvas');
    const gl = this.canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false,
    });
    if (!gl) return;
    this.gl = gl;
    this.lost = false;
    // A software renderer (no usable GPU, or one the browser blocks): the
    // filters still run on it, but Fit is cheaper on the 2D canvas there.
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    this.software = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);
    this.canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    this.filterProg = this._program(FILTER_FRAG);
    this.persistProg = this._program(PERSIST_FRAG);
    this.vao = gl.createVertexArray();
    this.srcTex = this._texture();
    this.persist = [this._texture(), this._texture()];
    this.fbos = this.persist.map((t) => {
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      return fb;
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.w = 0;
    this.h = 0;
    this.latest = 0; // which persistence texture holds the last frame
    this.persistValid = false;
  }

  _program(fragSrc) {
    const gl = this.gl;
    const shader = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fragSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const uniforms = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name;
      uniforms[name] = gl.getUniformLocation(p, name);
    }
    return { p, uniforms };
  }

  _texture() {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  _alloc(w, h) {
    const gl = this.gl;
    for (const t of [this.srcTex, ...this.persist]) {
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    this.w = w;
    this.h = h;
    this.persistValid = false;
  }

  // The bound texture's mipmaps, made only when asked: the CRT filter's
  // glow is the one thing that reads them. Without, the texture samples
  // level 0 only (a mipmapped filter with no mipmaps samples as black).
  _mipmaps(mips) {
    const gl = this.gl;
    if (mips) gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  }

  // A new frame: the crop (x, y, w, h) of the RGBA raster (rowWidth wide).
  // With persistence, it's mixed into the fading copy of the last frames.
  // mips: the filter about to draw it reads mipmaps (crt).
  upload(data, rowWidth, crop, persistence, mips) {
    const gl = this.gl;
    if (crop.w !== this.w || crop.h !== this.h) this._alloc(crop.w, crop.h);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowWidth);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, crop.x);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, crop.y);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, crop.w, crop.h, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    this._mipmaps(mips);
    if (!persistence) {
      this.persistValid = false;
      return;
    }
    const next = this.latest ^ 1;
    const { p, uniforms } = this.persistProg;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbos[next]);
    gl.viewport(0, 0, this.w, this.h);
    gl.useProgram(p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.persist[this.latest]);
    gl.uniform1i(uniforms.cur, 0);
    gl.uniform1i(uniforms.prev, 1);
    gl.uniform1f(uniforms.decay, this.persistValid ? 0.55 : 0);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.persist[next]);
    this._mipmaps(mips);
    this.latest = next;
    this.persistValid = true;
  }

  // Draws the last frame with the filter at w x h device pixels into
  // this.canvas, which the page shows.
  render(filter, w, h) {
    const gl = this.gl;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const mode = MODES[filter] ?? 0;
    const tex = this.persistValid ? this.persist[this.latest] : this.srcTex;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const { p, uniforms } = this.filterProg;
    gl.viewport(0, 0, w, h);
    gl.useProgram(p);
    gl.uniform1i(uniforms.src, 0);
    gl.uniform2f(uniforms.srcSize, this.w, this.h);
    gl.uniform2f(uniforms.outSize, w, h);
    gl.uniform1i(uniforms.mode, mode);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
