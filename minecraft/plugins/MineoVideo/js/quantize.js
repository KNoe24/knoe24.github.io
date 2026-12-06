// Per-frame colour quantisation to 256 colours (median cut) with optional Floyd-Steinberg dithering,
// plus brightness / contrast / saturation adjustment and duplicate-frame comparison.
(function (MV) {
  'use strict';

  /** In-place adjustment of RGBA pixels. brightness/contrast/saturation in -100..100. */
  function adjust(rgba, brightness, contrast, saturation) {
    if (!brightness && !contrast && !saturation) return;
    const b = brightness * 2.55;
    const c = (100 + contrast) / 100;
    const s = (100 + saturation) / 100;
    const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
    for (let i = 0; i < rgba.length; i += 4) {
      let r = (rgba[i] - 128) * c + 128 + b;
      let g = (rgba[i + 1] - 128) * c + 128 + b;
      let bl = (rgba[i + 2] - 128) * c + 128 + b;
      const l = 0.299 * r + 0.587 * g + 0.114 * bl;
      r = l + (r - l) * s;
      g = l + (g - l) * s;
      bl = l + (bl - l) * s;
      rgba[i] = clamp(r);
      rgba[i + 1] = clamp(g);
      rgba[i + 2] = clamp(bl);
    }
  }

  /** Mean absolute RGB difference between two RGBA buffers (0..255). */
  function difference(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i += 4) {
      sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    }
    return sum / (a.length / 4) / 3;
  }

  function buildPalette(rgba) {
    const count = new Uint32Array(32768);
    const sumR = new Float64Array(32768);
    const sumG = new Float64Array(32768);
    const sumB = new Float64Array(32768);
    for (let i = 0; i < rgba.length; i += 4) {
      const key = ((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3);
      count[key]++;
      sumR[key] += rgba[i];
      sumG[key] += rgba[i + 1];
      sumB[key] += rgba[i + 2];
    }
    const keys = [];
    for (let k = 0; k < 32768; k++) if (count[k]) keys.push(k);

    const makeBox = (list) => {
      let rmin = 31, rmax = 0, gmin = 31, gmax = 0, bmin = 31, bmax = 0, n = 0;
      for (const k of list) {
        const r = k >> 10, g = (k >> 5) & 31, b = k & 31;
        if (r < rmin) rmin = r; if (r > rmax) rmax = r;
        if (g < gmin) gmin = g; if (g > gmax) gmax = g;
        if (b < bmin) bmin = b; if (b > bmax) bmax = b;
        n += count[k];
      }
      const ranges = [rmax - rmin, gmax - gmin, bmax - bmin];
      const axis = ranges.indexOf(Math.max(...ranges));
      return { list, n, axis, range: ranges[axis] };
    };

    const boxes = [makeBox(keys)];
    while (boxes.length < 256) {
      let pick = -1;
      let score = 0;
      boxes.forEach((box, i) => {
        if (box.list.length < 2) return;
        const s = box.n * (box.range + 1);
        if (s > score) { score = s; pick = i; }
      });
      if (pick < 0) break;
      const box = boxes[pick];
      const shift = box.axis === 0 ? 10 : box.axis === 1 ? 5 : 0;
      const sorted = box.list.slice().sort((a, b) => ((a >> shift) & 31) - ((b >> shift) & 31));
      let half = box.n / 2;
      let cut = 1;
      for (let i = 0; i < sorted.length - 1; i++) {
        half -= count[sorted[i]];
        if (half <= 0) { cut = i + 1; break; }
        cut = i + 1;
      }
      boxes.splice(pick, 1, makeBox(sorted.slice(0, cut)), makeBox(sorted.slice(cut)));
    }

    const palette = new Uint8Array(1024);
    const colors = [];
    boxes.forEach((box, i) => {
      let n = 0, r = 0, g = 0, b = 0;
      for (const k of box.list) { n += count[k]; r += sumR[k]; g += sumG[k]; b += sumB[k]; }
      const c = [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
      colors.push(c);
      palette.set([c[0], c[1], c[2], 255], i * 4);
    });
    for (let i = boxes.length; i < 256; i++) palette.set([0, 0, 0, 255], i * 4);
    return { palette, colors };
  }

  /** Quantise one RGBA frame. Returns { indices: Uint8Array(w*h), palette: Uint8Array(1024) }. */
  function quantize(rgba, width, height, dither) {
    const { palette, colors } = buildPalette(rgba);
    const cache = new Int16Array(262144).fill(-1);
    const nearest = (r, g, b) => {
      const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
      let idx = cache[key];
      if (idx >= 0) return idx;
      let best = 1e9;
      for (let i = 0; i < colors.length; i++) {
        const c = colors[i];
        const dr = r - c[0], dg = g - c[1], db = b - c[2];
        const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
        if (d < best) { best = d; idx = i; }
      }
      cache[key] = idx;
      return idx;
    };
    const indices = new Uint8Array(width * height);
    if (!dither) {
      for (let p = 0, i = 0; p < indices.length; p++, i += 4) indices[p] = nearest(rgba[i], rgba[i + 1], rgba[i + 2]);
      return { indices, palette };
    }
    let cur = new Float32Array((width + 2) * 3);
    let next = new Float32Array((width + 2) * 3);
    const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
    for (let y = 0; y < height; y++) {
      next.fill(0);
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const e = (x + 1) * 3;
        const r = clamp(rgba[i] + cur[e]);
        const g = clamp(rgba[i + 1] + cur[e + 1]);
        const b = clamp(rgba[i + 2] + cur[e + 2]);
        const idx = nearest(r, g, b);
        indices[y * width + x] = idx;
        const c = colors[idx];
        const er = r - c[0], eg = g - c[1], eb = b - c[2];
        cur[e + 3] += er * 7 / 16; cur[e + 4] += eg * 7 / 16; cur[e + 5] += eb * 7 / 16;
        next[e - 3] += er * 3 / 16; next[e - 2] += eg * 3 / 16; next[e - 1] += eb * 3 / 16;
        next[e] += er * 5 / 16; next[e + 1] += eg * 5 / 16; next[e + 2] += eb * 5 / 16;
        next[e + 3] += er / 16; next[e + 4] += eg / 16; next[e + 5] += eb / 16;
      }
      const t = cur; cur = next; next = t;
    }
    return { indices, palette };
  }

  MV.quantize = { adjust, difference, quantize };
})(globalThis.MV = globalThis.MV || {});
