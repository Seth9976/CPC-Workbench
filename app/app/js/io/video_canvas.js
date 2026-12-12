// Blits the gate array's raw framebuffer ({width, height, data: Uint8ClampedArray
// RGBA}) onto the visible <canvas>, scaling to fit. Uses an offscreen canvas as an
// intermediate ImageData target since the framebuffer's native resolution (a full
// PAL raster, border included) is larger than what we display.
//
// With a display filter or phosphor persistence on (video_gl.js), or Fit
// scaling on a GPU, WebGL2 draws the picture at the canvas's device-pixel
// size into its own canvas, shown over this one (#screen-gl, stacked by
// style.css) at the same size; this canvas stays underneath for the pointer
// (light pen, AMX mouse) and is then always backed at its displayed size.
import { GlRenderer } from './video_gl.js';

export class VideoCanvas {
  constructor(canvasEl) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.offscreen = document.createElement('canvas');
    this.offCtx = this.offscreen.getContext('2d');
    this._displayScale = 0; // forces recompute on first blit
    // 'integer' (below) or 'fit': fill the wrapper at any size, "sharp
    // bilinear": the picture is scaled nearest-neighbour by a whole number
    // just above the target (prescale), then smoothly down to the canvas,
    // whose backing store is exactly the displayed size in device pixels, so
    // the browser adds no resize of its own. Every CPC pixel comes out the
    // same size; only its edges blend over one device pixel.
    this.scaling = 'integer';
    this.prescale = document.createElement('canvas');
    this.preCtx = this.prescale.getContext('2d');
    this._pre = 1; // prescale's factor (sized only when the 2D path draws Fit)
    this._nativeW = 0; // the picture's own size: crop width x twice its height
    this._nativeH = 0;
    this._crop = null;
    this.filter = 'none'; // none, scanlines, crt, tv (video_gl.js)
    this.persistence = false;
    this._gl = undefined; // GlRenderer, null if unavailable; made on first use
    this._frame = null; // the last frame's raster, to upload again when paused
    this._glStale = true; // the GL renderer hasn't got the last frame
    // The canvas's CSS box was previously left to `max-width`/`max-height`/
    // `aspect-ratio` in style.css, which lets the browser shrink it to fit
    // the wrapper by whatever fractional factor makes the arithmetic work
    // out (e.g. 592.867px displayed for an 816px-wide backing buffer, a
    // ~0.7266x scale). `image-rendering: pixelated` makes THAT resize
    // nearest-neighbor too, so a non-integer downscale factor drops source
    // columns unevenly -- the exact same lossy-minification bug already
    // fixed once inside blit()'s own drawImage step, just recurring one
    // layer further out, in the browser's own layout compositing, which is
    // why that earlier fix alone didn't resolve the reported cropping.
    // Fixed by never letting CSS pick the displayed size: we compute the
    // largest INTEGER scale factor that fits the wrapper and set the
    // canvas's style.width/height explicitly, so both the internal
    // drawImage step and the final on-screen size are always
    // whole-pixel-multiple, artifact-free scales.
    if (typeof ResizeObserver !== 'undefined' && canvasEl.parentElement) {
      this._resizeObserver = new ResizeObserver(() => this._recomputeDisplayScale());
      this._resizeObserver.observe(canvasEl.parentElement);
    }
  }

  // Whether the filters can run (WebGL2); creates the renderer.
  get filtersAvailable() {
    if (this._gl === undefined) this._gl = GlRenderer.create();
    return !!this._gl && !this._gl.lost;
  }

  // Filters and persistence need WebGL. Fit scaling takes it too on a GPU:
  // one pass at device size instead of the 2D path's nearest-neighbour
  // blow-up into a canvas up to 4x the picture plus a smoothed shrink, the
  // costliest part of a shown frame on a slow computer with a Retina
  // screen. On a software renderer the 2D path is cheaper.
  get _useGl() {
    if (this.filter !== 'none' || this.persistence) return this.filtersAvailable;
    return this.scaling === 'fit' && this.filtersAvailable && !this._gl.software;
  }

  setFilter(name) {
    this.filter = ['scanlines', 'crt', 'tv'].includes(name) ? name : 'none';
    this._restyle();
  }

  setPersistence(on) {
    this.persistence = !!on;
    this._restyle();
  }

  // The canvas's backing size depends on the path (2D integer mode draws
  // at the picture's own size, GL always at device pixels).
  _restyle() {
    this._glStale = true;
    this._displayScale = 0;
    this._recomputeDisplayScale();
    if (this._crop) this._draw();
  }

  setScaling(mode) {
    this.scaling = mode === 'fit' ? 'fit' : 'integer';
    this._glStale = true;
    this._displayScale = 0;
    this._recomputeDisplayScale();
    if (this._crop) this._draw();
  }

  _recomputeDisplayScale() {
    const wrapper = this.canvas.parentElement;
    const nativeW = this._nativeW;
    const nativeH = this._nativeH;
    if (!wrapper || !nativeW || !nativeH) return;
    // The wrapper's content box (its padding is not room for the picture).
    const cs = getComputedStyle(wrapper);
    const availW = wrapper.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = wrapper.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (availW <= 0 || availH <= 0) return;
    if (this.scaling === 'fit') {
      const dpr = window.devicePixelRatio || 1;
      // Whole device pixels, the canvas's border (1 CSS px each side) left out.
      const border = 2;
      const k = Math.min(((availW - border) * dpr) / nativeW, ((availH - border) * dpr) / nativeH);
      const w = Math.max(1, Math.floor(nativeW * k));
      const h = Math.max(1, Math.floor(nativeH * k));
      if (this._displayScale === -1 && this.canvas.width === w && this.canvas.height === h && this._displayDpr === dpr) return;
      this._displayScale = -1;
      this._displayDpr = dpr;
      this.canvas.width = w;
      this.canvas.height = h;
      this.canvas.style.width = `${w / dpr}px`;
      this.canvas.style.height = `${h / dpr}px`;
      this._pre = Math.max(1, Math.ceil(Math.max(w / nativeW, h / nativeH)));
      this._sizeGlCanvas();
      if (this._crop) this._draw();
      return;
    }
    // With a filter the backing store is the displayed size (below).
    const gl = this._useGl;
    if (!gl && (this.canvas.width !== nativeW || this.canvas.height !== nativeH)) {
      this.canvas.width = nativeW;
      this.canvas.height = nativeH;
      this._displayScale = 0;
    }
    // Work in PHYSICAL device pixels, not CSS pixels. Setting style.width/
    // height to an integer multiple in CSS pixels only guarantees an exact
    // pixel mapping if devicePixelRatio is also an integer (e.g. 1x/2x
    // "Retina"). On the very common fractional-DPI case (Linux/Windows
    // 125%/150% display scaling, or any non-integer browser zoom),
    // devicePixelRatio applies its OWN CSS-px -> physical-px resize on top
    // of ours, and `image-rendering: pixelated` is subject to that resize
    // too -- reintroducing the same nearest-neighbor artifact a third time,
    // one layer further out than the one fixed by this method in the first
    // place. Computing the integer scale against physical pixels (available
    // CSS size * dpr) and then converting back to a CSS size keeps the
    // buffer -> physical-pixel mapping an exact integer regardless of dpr.
    const dpr = window.devicePixelRatio || 1;
    const availPhysW = (availW - 2) * dpr; // the canvas's 1px border each side
    const availPhysH = (availH - 2) * dpr;
    const scale = Math.max(1, Math.floor(Math.min(availPhysW / nativeW, availPhysH / nativeH)));
    if (scale === this._displayScale && this._displayDpr === dpr) return;
    this._displayScale = scale;
    this._displayDpr = dpr;
    if (gl) {
      this.canvas.width = nativeW * scale;
      this.canvas.height = nativeH * scale;
    }
    this.canvas.style.width = `${(nativeW * scale) / dpr}px`;
    this.canvas.style.height = `${(nativeH * scale) / dpr}px`;
    this._sizeGlCanvas();
  }

  // The WebGL canvas over this one, at its CSS size (its backing store is
  // set by render()); shown only while the WebGL path draws.
  _sizeGlCanvas() {
    const c = this._gl?.canvas;
    if (!c) return;
    c.style.width = this.canvas.style.width;
    c.style.height = this.canvas.style.height;
  }

  _showGlCanvas(on) {
    const c = this._gl?.canvas;
    if (!c) return;
    if (on && !c.isConnected) {
      c.id = 'screen-gl';
      this.canvas.after(c);
      this._sizeGlCanvas();
    }
    c.hidden = !on;
  }

  blit(frameBuffer) {
    const { width, height, data, visibleWidth, visibleHeight, offsetX, offsetY } = frameBuffer;

    // Crop to the monitor window the gate array reports (a fixed area around
    // the picture, border included -- see gatearray.js DISPLAY_*).
    const srcW = visibleWidth && visibleWidth > 0 ? visibleWidth : width;
    const srcH = visibleHeight && visibleHeight > 0 ? visibleHeight : height;
    const srcX = offsetX || 0;
    const srcY = offsetY || 0;

    // The raster has 16 px per character in every mode (a mode 2 pixel is
    // one raster pixel), so 768 px for 48 characters; a CPC scanline is
    // about as tall as two mode 2 pixels are wide. Doubling every line
    // gives the monitor's shape (768x544, close to 4:3) with each line
    // exactly twice -- never a non-integer stretch, which with
    // `image-rendering: pixelated` draws some lines 2x and others 3x (or
    // drops columns when shrinking width).
    this._crop = { x: srcX, y: srcY, w: srcW, h: srcH };
    this._frame = { data, width, height };
    this._glStale = true;
    this._offStale = true;
    if (this._nativeW !== srcW || this._nativeH !== srcH * 2) {
      this._nativeW = srcW;
      this._nativeH = srcH * 2;
      this._displayScale = 0; // native size changed -- force a rescale below
    }
    if (!this._displayScale) this._recomputeDisplayScale();
    this._draw();
  }

  _draw() {
    const c = this._crop;
    const ctx = this.ctx;
    if (this._useGl) {
      // Draws the last uploaded frame, straight onto the shown canvas.
      if (this._glStale && this._frame?.data.byteLength) {
        this._gl.upload(this._frame.data, this._frame.width, c, this.persistence, this.filter === 'crt');
        this._glStale = false;
      }
      if (!this._gl.w) return;
      this._gl.render(this.filter, this.canvas.width, this.canvas.height);
      this._showGlCanvas(true);
      return;
    }
    this._showGlCanvas(false);
    this._syncOffscreen();
    if (this.scaling === 'fit' && this._displayScale === -1) {
      const pw = this._nativeW * this._pre, ph = this._nativeH * this._pre;
      if (this.prescale.width !== pw || this.prescale.height !== ph) {
        this.prescale.width = pw;
        this.prescale.height = ph;
      }
      this.preCtx.imageSmoothingEnabled = false;
      this.preCtx.drawImage(this.offscreen, c.x, c.y, c.w, c.h, 0, 0, this.prescale.width, this.prescale.height);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.prescale, 0, 0, this.canvas.width, this.canvas.height);
      return;
    }
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.offscreen, c.x, c.y, c.w, c.h, 0, 0, this.canvas.width, this.canvas.height);
  }

  // The frame into the offscreen canvas, only when something draws from it:
  // WebGL takes the frame itself, so with a filter on only a screenshot
  // needs it. Just the crop: two thirds of the buffer, on a slow computer
  // a few ms a frame less.
  _syncOffscreen() {
    const f = this._frame;
    if (!this._offStale || !f?.data.byteLength) return;
    this._offStale = false;
    if (this.offscreen.width !== f.width || this.offscreen.height !== f.height) {
      this.offscreen.width = f.width;
      this.offscreen.height = f.height;
    }
    const c = this._crop;
    this.offCtx.putImageData(new ImageData(f.data, f.width, f.height), 0, 0, c.x, c.y, c.w, c.h);
  }

  // A copy of what the screen shows now, at its backing size (tests: the
  // WebGL canvas can only be read in the task that drew it).
  shownCanvas() {
    const out = document.createElement('canvas');
    if (this._crop) this._draw();
    const src = this._useGl ? this._gl.canvas : this.canvas;
    out.width = src.width;
    out.height = src.height;
    out.getContext('2d').drawImage(src, 0, 0);
    return out;
  }

  // The picture at its own size (lines doubled), for Save Screenshot.
  snapshotCanvas() {
    const out = document.createElement('canvas');
    if (!this._crop) return out;
    this._syncOffscreen();
    const c = this._crop;
    out.width = this._nativeW;
    out.height = this._nativeH;
    const ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.offscreen, c.x, c.y, c.w, c.h, 0, 0, out.width, out.height);
    return out;
  }
}
