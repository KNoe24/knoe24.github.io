// MineoVideo encoding pipeline: MP4 -> frames -> 256-colour indexed frames -> MVTX atlas PNG -> pack ZIP.
// Frames are extracted by seeking an HTMLVideoElement (simple and reliable in every modern browser).
// Indexed frames are kept as Blobs (browsers may page them to disk), never as decoded RGBA.
(function (MV) {
  'use strict';

  const GENERATOR = 'MineoVideo Encoder 0.3.0';
  const ATLAS_PATH = 'assets/minecraft/textures/misc/powder_snow_outline.png';
  const METADATA_PATH = 'assets/mineovideo/videos.json';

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

  function loadVideo(file) {
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      // Kept in the document (practically invisible) so browsers keep decoding and presenting frames.
      video.style.cssText = 'position:fixed;left:0;bottom:0;width:4px;height:4px;opacity:0.01;pointer-events:none';
      const url = URL.createObjectURL(file);
      const dispose = () => { video.remove(); URL.revokeObjectURL(url); };
      video.onloadedmetadata = () => resolve({ video, dispose });
      video.onerror = () => { dispose(); reject(new Error(`The browser cannot decode "${file.name}".`)); };
      video.src = url;
      document.body.append(video);
    });
  }

  /**
   * Encodes one clip into indexed frames.
   * clip: { file, id, start, end, fps, scaleMode, crop:{left,right,top,bottom}, background '#rrggbb',
   *         brightness, contrast, saturation, dither, dupThreshold, fitMode, fadeInMs, fadeOutMs }
   * frame: { width, height } shared by every clip of the pack.
   */
  async function encodeClip(video, clip, frame, token, onFrame) {
    const frameCount = Math.max(1, Math.round((clip.end - clip.start) * clip.fps));
    const canvas = document.createElement('canvas');
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const srcW = video.videoWidth;
    const srcH = video.videoHeight;
    const cx = srcW * clip.crop.left / 100;
    const cy = srcH * clip.crop.top / 100;
    const cw = srcW * (1 - (clip.crop.left + clip.crop.right) / 100);
    const ch = srcH * (1 - (clip.crop.top + clip.crop.bottom) / 100);
    if (cw < 2 || ch < 2) throw new Error(`The crop of "${clip.id}" removes the whole picture.`);
    const place = placement(cw, ch, frame.width, frame.height, clip.scaleMode);

    const uniqueFrames = [];
    const palettes = [];
    const mapping = [];
    let previous = null;
    let duplicates = 0;
    const stats = { missedSourceFrames: 0 };
    const draw = () => {
      ctx.fillStyle = clip.background;
      ctx.fillRect(0, 0, frame.width, frame.height);
      ctx.drawImage(video, cx + place.sx, cy + place.sy, place.sw, place.sh, place.dx, place.dy, place.dw, place.dh);
      return ctx.getImageData(0, 0, frame.width, frame.height).data;
    };
    const usePlayback = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
    const source = usePlayback
      ? playbackFrames(video, clip.start, frameCount, clip.fps, draw, token, stats)
      : seekFrames(video, clip.start, frameCount, clip.fps, draw, token);
    const hadControls = video.controls;
    video.controls = false;
    video.muted = true;
    video.pause();

    let i = 0;
    try {
      for await (const rgba of source) {
        if (token.cancelled) throw new CancelledError();
        MV.quantize.adjust(rgba, clip.brightness, clip.contrast, clip.saturation);
        const same = previous && (clip.dupThreshold <= 0
          ? MV.quantize.difference(rgba, previous) === 0
          : MV.quantize.difference(rgba, previous) <= clip.dupThreshold);
        if (same) {
          duplicates++;
          mapping.push(uniqueFrames.length - 1);
        } else {
          const q = MV.quantize.quantize(rgba, frame.width, frame.height, clip.dither);
          uniqueFrames.push(new Blob([q.indices]));
          palettes.push(q.palette);
          mapping.push(uniqueFrames.length - 1);
          previous = rgba;
        }
        i++;
        onFrame(i, frameCount, duplicates);
        await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      video.controls = hadControls;
    }
    if (i !== frameCount) throw new Error(`Only ${i} of ${frameCount} frames of "${clip.id}" could be extracted.`);
    return {
      frameCount, uniqueFrames, palettes, mapping, duplicates,
      missedSourceFrames: stats.missedSourceFrames, extraction: usePlayback ? 'playback' : 'seek',
    };
  }

  /** Sequential timeline slots with a 2-tick gap; throws if everything does not fit in 24000 ticks. */
  function allocateTimeline(clips) {
    let cursor = 0;
    return clips.map((clip) => {
      const frames = Math.max(1, Math.round((clip.end - clip.start) * clip.fps));
      const startTick = cursor;
      const ticks = frames / clip.fps * 20;
      cursor = Math.ceil(startTick + ticks) + 2;
      if (startTick + ticks > MV.mvtx.TICKS_PER_DAY) {
        throw new Error('All cutscenes together must fit in 20 minutes of timeline (24000 ticks).');
      }
      return startTick;
    });
  }

  /**
   * Encodes every clip into one resource pack (one shared MVTX atlas).
   * project: { clips: [clip...], width, height, maxTexture }
   * clip may carry `video` (an already loaded <video>) instead of only `file`.
   */
  async function encodeProject(project, callbacks, token) {
    const report = callbacks.onProgress || (() => {});
    const started = performance.now();
    const clips = project.clips;
    if (!clips.length) throw new Error('Add at least one cutscene.');
    if (clips.length > MV.mvtx.MAX_VIDEOS) throw new Error(`At most ${MV.mvtx.MAX_VIDEOS} cutscenes per pack.`);
    const ids = new Set();
    clips.forEach((c) => {
      if (ids.has(c.id)) throw new Error(`Two cutscenes are named "${c.id}"; names must be unique.`);
      ids.add(c.id);
    });
    const startTicks = allocateTimeline(clips);
    const totalFrames = clips.reduce((n, c) => n + Math.max(1, Math.round((c.end - c.start) * c.fps)), 0);
    const frame = { width: project.width, height: project.height };

    const encoded = [];
    let doneFrames = 0;
    let duplicates = 0;
    for (let k = 0; k < clips.length; k++) {
      const clip = clips[k];
      const loaded = clip.video ? { video: clip.video, dispose: () => {} } : await loadVideo(clip.file);
      try {
        const result = await encodeClip(loaded.video, clip, frame, token, (i, n, dups) => {
          report({ stage: `Cutscene ${k + 1}/${clips.length} "${clip.id}": frames`, done: doneFrames + i,
            total: totalFrames, duplicates: duplicates + dups, fraction: (doneFrames + i) / totalFrames * 0.85,
            elapsedMs: performance.now() - started });
        });
        encoded.push(result);
        doneFrames += result.frameCount;
        duplicates += result.duplicates;
      } finally {
        loaded.dispose();
      }
    }

    const physical = encoded.reduce((n, e) => n + e.uniqueFrames.length, 0);
    const layout = MV.mvtx.planLayout(frame.width, frame.height, physical, totalFrames, clips.length, project.maxTexture);
    const mapping = [];
    const palettes = [];
    const uniqueFrames = [];
    const entries = [];
    encoded.forEach((e, k) => {
      const clip = clips[k];
      const physicalBase = uniqueFrames.length;
      entries.push({
        startTick: startTicks[k], frameCount: e.frameCount, fpsMilli: Math.round(clip.fps * 1000),
        mapOffset: mapping.length, fitMode: MV.mvtx.FIT_MODES[clip.fitMode], background: hexColor(clip.background),
        fadeInMs: clip.fadeInMs, fadeOutMs: clip.fadeOutMs,
      });
      e.mapping.forEach((m) => mapping.push(physicalBase + m));
      uniqueFrames.push(...e.uniqueFrames);
      palettes.push(...e.palettes);
    });

    const png = new MV.png.PngStreamWriter(layout.width, layout.height);
    try {
      await png.writeRow(MV.mvtx.headerRow(layout, entries));
      for (const row of MV.mvtx.mapRows(layout, mapping)) await png.writeRow(row);
      for (const row of MV.mvtx.paletteRows(layout, palettes)) await png.writeRow(row);
      for (let b = 0; b < uniqueFrames.length; b += layout.columns) {
        if (token.cancelled) throw new CancelledError();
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
    if (token.cancelled) throw new CancelledError();

    const metadata = {
      schema: 'mineovideo/pack',
      schemaVersion: 1,
      format: 'MVTX',
      formatVersion: MV.mvtx.FORMAT_VERSION,
      generator: GENERATOR,
      createdAt: new Date().toISOString(),
      texture: { path: ATLAS_PATH, width: layout.width, height: layout.height, vramBytes: layout.vramBytes },
      videos: clips.map((clip, k) => ({
        id: clip.id, startTick: startTicks[k], frameCount: encoded[k].frameCount, fps: clip.fps,
        durationSeconds: encoded[k].frameCount / clip.fps, width: frame.width, height: frame.height,
        fitMode: clip.fitMode, background: clip.background, fadeInMs: clip.fadeInMs, fadeOutMs: clip.fadeOutMs,
        uniqueFrames: encoded[k].uniqueFrames.length, source: clip.file ? clip.file.name : null, audio: null,
      })),
    };

    report({ stage: 'Building resource pack ZIP', done: totalFrames, total: totalFrames, duplicates,
      fraction: 0.97, elapsedMs: performance.now() - started });
    const files = Object.entries(MV.templateFiles).map(([name, data]) => ({ name, data }));
    files.push({ name: ATLAS_PATH, data: atlas });
    files.push({ name: METADATA_PATH, data: JSON.stringify(metadata, null, 2) });
    const zip = await MV.zip.buildZip(files);
    const sha1 = await sha1Hex(zip);
    report({ stage: 'Done', done: totalFrames, total: totalFrames, duplicates, fraction: 1,
      elapsedMs: performance.now() - started });

    return {
      zip, sha1, metadata, layout, atlasBytes: atlas.size, frameCount: totalFrames,
      uniqueFrames: physical, duplicates, elapsedMs: performance.now() - started,
      missedSourceFrames: encoded.reduce((n, e) => n + e.missedSourceFrames, 0),
      extraction: encoded[0].extraction,
    };
  }

  MV.encoder = { encodeProject, allocateTimeline, CancelledError, placement, METADATA_PATH };
})(globalThis.MV = globalThis.MV || {});
