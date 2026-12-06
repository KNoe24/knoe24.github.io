// MineoVideo encoding pipeline: MP4 -> frames -> 256-colour indexed frames -> MVTX atlas PNG -> pack ZIP.
// Frames are extracted by seeking an HTMLVideoElement (simple and reliable in every modern browser).
// Indexed frames are kept as Blobs (browsers may page them to disk), never as decoded RGBA.
(function (MV) {
  'use strict';

  const GENERATOR = 'MineoVideo Encoder 0.2.0';
  const ATLAS_PATH = 'assets/minecraft/textures/misc/powder_snow_outline.png';

  class CancelledError extends Error {
    constructor() {
      super('Encoding cancelled');
      this.name = 'CancelledError';
    }
  }

  function seekTo(video, time) {
    return new Promise((resolve, reject) => {
      const done = () => { cleanup(); resolve(); };
      const fail = () => { cleanup(); reject(new Error('The browser could not seek this video.')); };
      const cleanup = () => {
        video.removeEventListener('seeked', done);
        video.removeEventListener('error', fail);
      };
      video.addEventListener('seeked', done);
      video.addEventListener('error', fail);
      video.currentTime = time;
    });
  }

  const QUEUE_HIGH = 48;
  const QUEUE_LOW = 12;
  const STALL_MS = 20000;

  /**
   * Fast path: play the video once and capture presented frames with requestVideoFrameCallback.
   * Target time t is represented by the last presented frame whose mediaTime <= t. Playback pauses
   * while too many captured frames wait for quantisation, so memory stays bounded.
   */
  async function* playbackFrames(video, start, frameCount, fps, draw, token, stats) {
    const target = (i) => start + (i + 0.5) / fps;
    const queue = [];
    let next = 0;
    let prev = null;
    let finished = false;
    let handle = 0;
    let lastPresented = null;
    let wake = null;
    const notify = () => { if (wake) { const w = wake; wake = null; w(); } };
    const finish = () => {
      if (finished) return;
      while (next < frameCount && prev) { queue.push(prev); next++; }
      finished = true;
      video.cancelVideoFrameCallback(handle);
      video.removeEventListener('ended', finish);
      video.pause();
      notify();
    };
    const onFrame = (now, meta) => {
      if (finished) return;
      if (lastPresented !== null && meta.presentedFrames > lastPresented + 1) {
        stats.missedSourceFrames += meta.presentedFrames - lastPresented - 1;
      }
      lastPresented = meta.presentedFrames;
      while (next < frameCount && prev && target(next) < meta.mediaTime) { queue.push(prev); next++; }
      prev = draw();
      if (next >= frameCount) { finish(); return; }
      if (queue.length >= QUEUE_HIGH && !video.paused) video.pause();
      handle = video.requestVideoFrameCallback(onFrame);
      notify();
    };

    await seekTo(video, start);
    video.addEventListener('ended', finish);
    handle = video.requestVideoFrameCallback(onFrame);
    await video.play();
    try {
      for (;;) {
        if (token.cancelled) throw new CancelledError();
        if (queue.length) {
          const frame = queue.shift();
          if (!finished && video.paused && queue.length <= QUEUE_LOW) await video.play();
          yield frame;
          continue;
        }
        if (finished) return;
        if (video.paused) await video.play();
        const stalled = await new Promise((resolve) => {
          wake = () => resolve(false);
          setTimeout(() => resolve(true), STALL_MS);
        });
        if (stalled && !queue.length && !finished) throw new Error('Video playback stalled while extracting frames.');
      }
    } finally {
      finished = true;
      video.cancelVideoFrameCallback(handle);
      video.removeEventListener('ended', finish);
      video.pause();
    }
  }

  /** Compatibility path for browsers without requestVideoFrameCallback: one seek per frame (slower). */
  async function* seekFrames(video, start, frameCount, fps, draw, token) {
    for (let i = 0; i < frameCount; i++) {
      if (token.cancelled) throw new CancelledError();
      await seekTo(video, Math.min(start + (i + 0.5) / fps, video.duration - 0.001));
      yield draw();
    }
  }

  /** Destination rectangle for drawing the (cropped) source into a w x h frame. */
  function placement(srcW, srcH, w, h, mode) {
    if (mode === 'stretch') return { sx: 0, sy: 0, sw: srcW, sh: srcH, dx: 0, dy: 0, dw: w, dh: h };
    const srcAspect = srcW / srcH;
    const dstAspect = w / h;
    if (mode === 'cover') {
      if (srcAspect > dstAspect) {
        const sw = srcH * dstAspect;
        return { sx: (srcW - sw) / 2, sy: 0, sw, sh: srcH, dx: 0, dy: 0, dw: w, dh: h };
      }
      const sh = srcW / dstAspect;
      return { sx: 0, sy: (srcH - sh) / 2, sw: srcW, sh, dx: 0, dy: 0, dw: w, dh: h };
    }
    // contain
    if (srcAspect > dstAspect) {
      const dh = w / srcAspect;
      return { sx: 0, sy: 0, sw: srcW, sh: srcH, dx: 0, dy: (h - dh) / 2, dw: w, dh };
    }
    const dw = h * srcAspect;
    return { sx: 0, sy: 0, sw: srcW, sh: srcH, dx: (w - dw) / 2, dy: 0, dw, dh: h };
  }

  function hexColor(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    const v = m ? parseInt(m[1], 16) : 0;
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255, 255];
  }

  async function sha1Hex(blob) {
    if (!globalThis.crypto || !crypto.subtle) return null;
    const digest = await crypto.subtle.digest('SHA-1', await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * settings: { start, end, fps, width, height, scaleMode, crop:{left,right,top,bottom} (percent),
   *   background '#rrggbb', brightness, contrast, saturation, dither, dupThreshold,
   *   maxTexture, fitMode ('contain'|'cover'|'stretch'), fadeInMs, fadeOutMs, startTick, name }
   * callbacks: onProgress({stage, done, total, duplicates, fraction})
   */
  async function encode(video, settings, callbacks, token) {
    const s = settings;
    const report = callbacks.onProgress || (() => {});
    const check = () => { if (token.cancelled) throw new CancelledError(); };
    const frameCount = Math.max(1, Math.round((s.end - s.start) * s.fps));
    const durationTicks = frameCount / s.fps * 20;
    if (s.startTick + durationTicks > MV.mvtx.TICKS_PER_DAY) {
      throw new Error('Start tick + duration must stay below tick 24000 (20 minutes).');
    }

    const canvas = document.createElement('canvas');
    canvas.width = s.width;
    canvas.height = s.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const srcW = video.videoWidth;
    const srcH = video.videoHeight;
    const cx = srcW * s.crop.left / 100;
    const cy = srcH * s.crop.top / 100;
    const cw = srcW * (1 - (s.crop.left + s.crop.right) / 100);
    const ch = srcH * (1 - (s.crop.top + s.crop.bottom) / 100);
    if (cw < 2 || ch < 2) throw new Error('The crop removes the whole picture.');
    const place = placement(cw, ch, s.width, s.height, s.scaleMode);
    const bg = hexColor(s.background);

    const uniqueFrames = [];
    const palettes = [];
    const mapping = [];
    let previous = null;
    let duplicates = 0;
    const started = performance.now();
    const stats = { missedSourceFrames: 0 };
    const draw = () => {
      ctx.fillStyle = s.background;
      ctx.fillRect(0, 0, s.width, s.height);
      ctx.drawImage(video, cx + place.sx, cy + place.sy, place.sw, place.sh, place.dx, place.dy, place.dw, place.dh);
      return ctx.getImageData(0, 0, s.width, s.height).data;
    };
    const usePlayback = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
    const source = usePlayback
      ? playbackFrames(video, s.start, frameCount, s.fps, draw, token, stats)
      : seekFrames(video, s.start, frameCount, s.fps, draw, token);
    const hadControls = video.controls;
    video.controls = false;
    video.muted = true;
    video.pause();

    let i = 0;
    try {
      for await (const rgba of source) {
        check();
        MV.quantize.adjust(rgba, s.brightness, s.contrast, s.saturation);

        const same = previous && (s.dupThreshold <= 0
          ? MV.quantize.difference(rgba, previous) === 0
          : MV.quantize.difference(rgba, previous) <= s.dupThreshold);
        if (same) {
          duplicates++;
          mapping.push(uniqueFrames.length - 1);
        } else {
          const q = MV.quantize.quantize(rgba, s.width, s.height, s.dither);
          uniqueFrames.push(new Blob([q.indices]));
          palettes.push(q.palette);
          mapping.push(uniqueFrames.length - 1);
          previous = rgba;
        }
        i++;
        report({ stage: 'Extracting and quantising frames', done: i, total: frameCount, duplicates,
          fraction: i / frameCount * 0.85, elapsedMs: performance.now() - started });
        await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      video.controls = hadControls;
    }
    if (i !== frameCount) throw new Error(`Only ${i} of ${frameCount} frames could be extracted.`);

    const layout = MV.mvtx.planLayout(s.width, s.height, uniqueFrames.length, frameCount, 1, s.maxTexture);
    const videoEntry = {
      startTick: s.startTick, frameCount, fpsMilli: Math.round(s.fps * 1000), mapOffset: 0,
      fitMode: MV.mvtx.FIT_MODES[s.fitMode], background: bg, fadeInMs: s.fadeInMs, fadeOutMs: s.fadeOutMs,
    };

    const png = new MV.png.PngStreamWriter(layout.width, layout.height);
    try {
      await png.writeRow(MV.mvtx.headerRow(layout, [videoEntry]));
      for (const row of MV.mvtx.mapRows(layout, mapping)) await png.writeRow(row);
      for (const row of MV.mvtx.paletteRows(layout, palettes)) await png.writeRow(row);
      for (let b = 0; b < uniqueFrames.length; b += layout.columns) {
        check();
        const band = await Promise.all(uniqueFrames.slice(b, b + layout.columns)
          .map(async (blob) => new Uint8Array(await blob.arrayBuffer())));
        for (const row of MV.mvtx.bandRows(layout, band)) await png.writeRow(row);
        report({ stage: 'Writing texture atlas', done: Math.min(b + layout.columns, uniqueFrames.length),
          total: uniqueFrames.length, duplicates,
          fraction: 0.85 + 0.12 * Math.min(1, (b + layout.columns) / uniqueFrames.length),
          elapsedMs: performance.now() - started });
      }
    } catch (error) {
      await png.abort();
      throw error;
    }
    const atlas = await png.finish();
    check();

    const metadata = {
      schema: 'mineovideo/pack',
      schemaVersion: 1,
      format: 'MVTX',
      formatVersion: MV.mvtx.FORMAT_VERSION,
      generator: GENERATOR,
      createdAt: new Date().toISOString(),
      texture: { path: ATLAS_PATH, width: layout.width, height: layout.height, vramBytes: layout.vramBytes },
      videos: [{
        id: s.name, startTick: s.startTick, frameCount, fps: s.fps,
        durationSeconds: frameCount / s.fps, width: s.width, height: s.height, fitMode: s.fitMode,
        background: s.background, fadeInMs: s.fadeInMs, fadeOutMs: s.fadeOutMs,
        uniqueFrames: uniqueFrames.length, audio: null,
      }],
    };

    report({ stage: 'Building resource pack ZIP', done: frameCount, total: frameCount, duplicates, fraction: 0.97,
      elapsedMs: performance.now() - started });
    const entries = Object.entries(MV.templateFiles).map(([name, data]) => ({ name, data }));
    entries.push({ name: ATLAS_PATH, data: atlas });
    entries.push({ name: 'assets/mineovideo/videos.json', data: JSON.stringify(metadata, null, 2) });
    const zip = await MV.zip.buildZip(entries);
    const sha1 = await sha1Hex(zip);
    report({ stage: 'Done', done: frameCount, total: frameCount, duplicates, fraction: 1, elapsedMs: performance.now() - started });

    return {
      zip, sha1, metadata, layout, atlasBytes: atlas.size, frameCount,
      uniqueFrames: uniqueFrames.length, duplicates, elapsedMs: performance.now() - started,
      missedSourceFrames: stats.missedSourceFrames, extraction: usePlayback ? 'playback' : 'seek',
    };
  }

  MV.encoder = { encode, CancelledError, placement };
})(globalThis.MV = globalThis.MV || {});
