// MVTX v1 layout and row generation - JavaScript twin of tools/poc/mvtx.py (see docs/FORMAT.md).
(function (MV) {
  'use strict';

  const MAGIC = [77, 86, 84, 88];
  const FORMAT_VERSION = 1;
  const HEADER_FIXED_TEXELS = 16;
  const VIDEO_ENTRY_TEXELS = 8;
  const MAX_VIDEOS = 64;
  const PALETTE_SIZE = 256;
  const TICKS_PER_DAY = 24000;
  const FIT_MODES = { stretch: 0, contain: 1, cover: 2 };

  function planLayout(frameWidth, frameHeight, physicalFrames, mapEntries, videoCount, maxTexture) {
    if (frameWidth <= 0 || frameHeight <= 0 || physicalFrames <= 0) {
      throw new Error('frame size and frame count must be positive');
    }
    const packed = Math.ceil(frameWidth / 4);
    const minWidth = Math.max(32, HEADER_FIXED_TEXELS + VIDEO_ENTRY_TEXELS * videoCount);
    let best = null;
    let bestKey = null;
    for (let columns = 1; columns <= Math.floor(maxTexture / packed); columns++) {
      const width = columns * packed;
      if (width < minWidth) continue;
      const dataRows = Math.ceil(physicalFrames / columns);
      const mapRows = Math.ceil(mapEntries / width);
      const paletteRows = Math.ceil(physicalFrames * PALETTE_SIZE / width);
      const mapY = 1;
      const paletteY = mapY + mapRows;
      const dataY = paletteY + paletteRows;
      const height = dataY + dataRows * frameHeight;
      if (height > maxTexture) continue;
      const key = [Math.max(width, height), width * height];
      if (bestKey === null || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
        bestKey = key;
        best = {
          frameWidth, frameHeight, packedWidth: packed, columns, width, height,
          mapOriginY: mapY, paletteOriginY: paletteY, dataOriginY: dataY,
          physicalFrames, mapEntries, vramBytes: width * height * 4,
        };
      }
    }
    if (!best) {
      throw new Error(`${physicalFrames} frames of ${frameWidth}x${frameHeight} do not fit in a ` +
        `${maxTexture}x${maxTexture} texture`);
    }
    return best;
  }

  /** Largest frame count that fits (binary search), used for warnings. */
  function maxFramesThatFit(frameWidth, frameHeight, maxTexture) {
    let lo = 0;
    let hi = 200000;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi + 1) / 2);
      try {
        planLayout(frameWidth, frameHeight, mid, mid, 1, maxTexture);
        lo = mid;
      } catch (e) {
        hi = mid - 1;
      }
    }
    return lo;
  }

  function putU32(row, texel, value) {
    if (!(value >= 0 && value < 2 ** 31) || !Number.isInteger(value)) {
      throw new Error('header value out of range: ' + value);
    }
    const o = texel * 4;
    row[o] = (value >>> 24) & 255;
    row[o + 1] = (value >>> 16) & 255;
    row[o + 2] = (value >>> 8) & 255;
    row[o + 3] = value & 255;
  }

  function headerRow(layout, videos) {
    if (videos.length < 1 || videos.length > MAX_VIDEOS) throw new Error('1..64 videos per pack');
    const row = new Uint8Array(layout.width * 4);
    row.set(MAGIC, 0);
    const fixed = [FORMAT_VERSION, layout.frameWidth, layout.frameHeight, layout.packedWidth, layout.columns,
      layout.dataOriginY, layout.physicalFrames, layout.paletteOriginY, layout.mapOriginY, videos.length];
    fixed.forEach((v, i) => putU32(row, i + 1, v));
    videos.forEach((video, v) => {
      const x = HEADER_FIXED_TEXELS + v * VIDEO_ENTRY_TEXELS;
      putU32(row, x, video.startTick);
      putU32(row, x + 1, video.frameCount);
      putU32(row, x + 2, video.fpsMilli);
      putU32(row, x + 3, video.mapOffset);
      putU32(row, x + 4, video.fitMode);
      row.set(video.background, (x + 5) * 4);
      putU32(row, x + 6, video.fadeInMs);
      putU32(row, x + 7, video.fadeOutMs);
    });
    return row;
  }

  function* mapRows(layout, mapping) {
    for (let start = 0; start < mapping.length; start += layout.width) {
      const row = new Uint8Array(layout.width * 4);
      const end = Math.min(mapping.length, start + layout.width);
      for (let i = start; i < end; i++) putU32(row, i - start, mapping[i]);
      yield row;
    }
  }

  /** palettes: array of Uint8Array(1024), one per physical frame. */
  function* paletteRows(layout, palettes) {
    const rowBytes = layout.width * 4;
    const total = layout.dataOriginY - layout.paletteOriginY;
    const all = new Uint8Array(total * rowBytes);
    palettes.forEach((p, i) => all.set(p, i * PALETTE_SIZE * 4));
    for (let r = 0; r < total; r++) yield all.subarray(r * rowBytes, (r + 1) * rowBytes);
  }

  /** Yields the rows of one band; frames = array of Uint8Array(fw*fh) palette indices. */
  function* bandRows(layout, frames) {
    const fw = layout.frameWidth;
    const packedBytes = layout.packedWidth * 4;
    const row = new Uint8Array(layout.width * 4);
    for (let y = 0; y < layout.frameHeight; y++) {
      row.fill(0);
      frames.forEach((frame, i) => row.set(frame.subarray(y * fw, (y + 1) * fw), i * packedBytes));
      yield row;
    }
  }

  MV.mvtx = {
    MAGIC, FORMAT_VERSION, MAX_VIDEOS, PALETTE_SIZE, TICKS_PER_DAY, FIT_MODES,
    planLayout, maxFramesThatFit, headerRow, mapRows, paletteRows, bandRows,
  };
})(globalThis.MV = globalThis.MV || {});
