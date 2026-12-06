// MineoVideo Encoder user interface.
(function (MV) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const state = { file: null, url: null, video: $('preview'), token: null, downloadUrl: null };
  const MiB = 1024 * 1024;

  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < MiB) return (n / 1024).toFixed(1) + ' KiB';
    if (n < 1024 * MiB) return (n / MiB).toFixed(1) + ' MiB';
    return (n / 1024 / MiB).toFixed(2) + ' GiB';
  }

  function formatTime(ms) {
    if (!isFinite(ms)) return '–';
    const s = Math.round(ms / 1000);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function num(id, fallback) {
    const v = parseFloat($(id).value);
    return Number.isFinite(v) ? v : fallback;
  }

  function settings() {
    return {
      start: Math.max(0, num('start', 0)),
      end: Math.max(0, num('end', 0)),
      fps: num('fps', 30),
      width: Math.round(num('width', 320)),
      height: Math.round(num('height', 180)),
      scaleMode: $('scaleMode').value,
      background: $('background').value,
      crop: { left: num('cropLeft', 0), right: num('cropRight', 0), top: num('cropTop', 0), bottom: num('cropBottom', 0) },
      brightness: num('brightness', 0),
      contrast: num('contrast', 0),
      saturation: num('saturation', 0),
      dither: $('dither').checked,
      dupThreshold: num('dupThreshold', 0),
      maxTexture: parseInt($('maxTexture').value, 10),
      fitMode: $('fitMode').value,
      fadeInMs: Math.round(num('fadeIn', 0)),
      fadeOutMs: Math.round(num('fadeOut', 0)),
      startTick: Math.round(num('startTick', 0)),
      name: ($('videoId').value || 'video').toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 32) || 'video',
    };
  }

  function validate(s) {
    const errors = [];
    const warnings = [];
    if (!state.file) errors.push('Choose a video first.');
    if (s.width < 16 || s.height < 16 || s.width > 1920 || s.height > 1080) errors.push('Resolution must be between 16×16 and 1920×1080.');
    if (state.file && !(s.end > s.start)) errors.push('End time must be after the start time.');
    if (state.video.duration && s.end > state.video.duration + 0.01) errors.push('End time is past the end of the video.');
    if (s.startTick < 0 || s.startTick > 23999) errors.push('Timeline start tick must be 0–23999.');
    if (!/^[a-z0-9_-]+$/.test($('videoId').value)) warnings.push('Video id may only contain a-z, 0-9, _ and -; it will be sanitised.');
    const frames = Math.max(1, Math.round((s.end - s.start) * s.fps));
    if (s.startTick + frames / s.fps * 20 > 24000) errors.push('Start tick + duration exceeds the 20-minute timeline.');
    const fit = MV.mvtx.maxFramesThatFit(s.width, s.height, s.maxTexture);
    if (frames > fit) {
      warnings.push(`Only ${fit} unique frames (${(fit / s.fps).toFixed(1)} s) fit in a ${s.maxTexture} texture at this ` +
        'resolution. Encoding fails unless duplicate removal saves enough frames – lower the resolution, FPS or duration.');
    }
    if (s.fps > 30) warnings.push('60 FPS is experimental: it doubles memory and only helps on clients rendering ≥ 60 FPS.');
    if (s.maxTexture > 8192) warnings.push('16384 textures fail to load on GPUs that do not support them (many laptops).');
    if (s.width % 4 !== 0) warnings.push('Widths that are multiples of 4 waste no texture space.');
    return { errors, warnings, frames };
  }

  function updateEstimates() {
    const s = settings();
    const { errors, warnings, frames } = validate(s);
    $('estFrames').textContent = state.file ? `${frames} (${(frames / s.fps).toFixed(1)} s)` : '–';
    let layout = null;
    try {
      layout = MV.mvtx.planLayout(s.width, s.height, frames, frames, 1, s.maxTexture);
    } catch (e) {
      layout = null;
    }
    $('estAtlas').textContent = layout ? `${layout.width} × ${layout.height}` : 'does not fit';
    $('estVram').textContent = layout ? formatBytes(layout.vramBytes) : '–';
    $('estRaw').textContent = formatBytes(s.width * s.height * 4 * frames);
    const packGuess = frames * s.width * s.height * (s.dither ? 0.75 : 0.45);
    $('estPack').textContent = '~' + formatBytes(packGuess);
    $('estPlay').textContent = `≤ ${s.fps} (min of encoded and client FPS)`;
    if (layout && layout.vramBytes > 256 * MiB) warnings.push(`GPU memory ${formatBytes(layout.vramBytes)} is high; low-end clients may struggle.`);
    if (packGuess > 200 * MiB) warnings.push('The pack may approach the 250 MiB download limit of 1.18+ clients.');

    const list = $('warnings');
    list.replaceChildren();
    errors.forEach((t) => { const li = document.createElement('li'); li.className = 'err'; li.textContent = t; list.append(li); });
    warnings.forEach((t) => { const li = document.createElement('li'); li.textContent = t; list.append(li); });
    $('encode').disabled = errors.length > 0 || state.token !== null;
  }

  async function estimateSourceFps(video) {
    if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) return null;
    return new Promise((resolve) => {
      const times = [];
      let handle = 0;
      const finish = () => {
        video.pause();
        video.cancelVideoFrameCallback(handle);
        video.currentTime = 0;
        const deltas = [];
        for (let i = 1; i < times.length; i++) deltas.push(times[i] - times[i - 1]);
        deltas.sort((a, b) => a - b);
        const median = deltas[Math.floor(deltas.length / 2)];
        resolve(median > 0 ? 1 / median : null);
      };
      const onFrame = (now, meta) => {
        times.push(meta.mediaTime);
        if (times.length >= 12) finish();
        else handle = video.requestVideoFrameCallback(onFrame);
      };
      handle = video.requestVideoFrameCallback(onFrame);
      video.play().catch(() => resolve(null));
      setTimeout(() => { if (times.length < 12) finish(); }, 2500);
    });
  }

  async function loadFile(file) {
    if (!file) return;
    if (state.url) URL.revokeObjectURL(state.url);
    state.file = file;
    state.url = URL.createObjectURL(file);
    const video = state.video;
    video.hidden = false;
    video.src = state.url;
    try {
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error('This browser cannot decode the file. Try an H.264 MP4.'));
      });
    } catch (e) {
      showError(e.message);
      state.file = null;
      updateEstimates();
      return;
    }
    $('info').hidden = false;
    $('infoName').textContent = file.name;
    $('infoSize').textContent = formatBytes(file.size);
    $('infoRes').textContent = `${video.videoWidth} × ${video.videoHeight}`;
    $('infoDur').textContent = video.duration.toFixed(2) + ' s';
    $('infoFps').textContent = 'measuring…';
    $('start').value = '0';
    $('end').value = video.duration.toFixed(2);
    $('videoId').value = (file.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 32)) || 'video';
    hideError();
    updateEstimates();
    const fps = await estimateSourceFps(video);
    $('infoFps').textContent = fps ? `≈ ${fps.toFixed(2)} (estimated)` : 'unknown';
  }

  function showError(message) {
    $('error').hidden = false;
    $('error').textContent = message;
  }

  function hideError() {
    $('error').hidden = true;
  }

  async function startEncode() {
    const s = settings();
    if (validate(s).errors.length) return;
    hideError();
    $('download').hidden = true;
    if (state.downloadUrl) URL.revokeObjectURL(state.downloadUrl);
    state.token = { cancelled: false };
    $('encode').disabled = true;
    $('cancel').disabled = false;
    document.querySelectorAll('.settings input, .settings select, .source input, .source button').forEach((el) => { el.disabled = true; });
    try {
      const result = await MV.encoder.encode(state.video, s, {
        onProgress: (p) => {
          $('bar').style.width = (p.fraction * 100).toFixed(1) + '%';
          $('stStage').textContent = p.stage;
          $('stFrames').textContent = `${p.done} / ${p.total}`;
          $('stDups').textContent = String(p.duplicates);
          $('stElapsed').textContent = formatTime(p.elapsedMs);
          if (p.fraction > 0 && p.fraction < 1) {
            $('stEta').textContent = formatTime(p.elapsedMs / p.fraction - p.elapsedMs);
          }
          if (p.stage.startsWith('Extracting')) $('stSpeed').textContent = (p.done / (p.elapsedMs / 1000)).toFixed(1) + ' frames/s';
        },
      }, state.token);
      state.downloadUrl = URL.createObjectURL(result.zip);
      const link = $('downloadLink');
      link.href = state.downloadUrl;
      link.download = `MineoVideo-${s.name}.zip`;
      $('outSize').textContent = formatBytes(result.zip.size);
      $('outAtlas').textContent = `${result.layout.width} × ${result.layout.height} (${formatBytes(result.atlasBytes)} compressed)`;
      $('outVram').textContent = formatBytes(result.layout.vramBytes);
      $('outUnique').textContent = `${result.uniqueFrames} of ${result.frameCount} (${result.duplicates} duplicates removed)`;
      $('outExtract').textContent = result.extraction === 'playback'
        ? `playback capture, ${result.missedSourceFrames} source frames missed`
        : 'seek per frame (browser lacks requestVideoFrameCallback)';
      $('outSha').textContent = result.sha1 || 'unavailable (needs a secure context)';
      $('download').hidden = false;
      $('stEta').textContent = '0:00';
      if (result.zip.size > 250 * MiB) showError('Warning: the pack is larger than 250 MiB and will be rejected by Minecraft clients.');
    } catch (error) {
      if (error instanceof MV.encoder.CancelledError) {
        $('stStage').textContent = 'Cancelled';
        $('bar').style.width = '0%';
      } else {
        console.error(error);
        showError(error.message || String(error));
        $('stStage').textContent = 'Failed';
      }
    } finally {
      state.token = null;
      $('cancel').disabled = true;
      document.querySelectorAll('.settings input, .settings select, .source input, .source button').forEach((el) => { el.disabled = false; });
      applyPresetLock();
      updateEstimates();
    }
  }

  function applyPresetLock() {
    const custom = $('preset').value === 'custom';
    $('width').disabled = !custom;
    $('height').disabled = !custom;
  }

  function init() {
    const drop = $('drop');
    $('file').addEventListener('change', (e) => loadFile(e.target.files[0]));
    drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') $('file').click(); });
    ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
    drop.addEventListener('drop', (e) => { e.preventDefault(); loadFile(e.dataTransfer.files[0]); });

    $('preset').addEventListener('change', () => {
      const v = $('preset').value;
      if (v !== 'custom') {
        const [w, h] = v.split('x');
        $('width').value = w;
        $('height').value = h;
      }
      applyPresetLock();
      updateEstimates();
    });
    $('setStart').addEventListener('click', () => { $('start').value = state.video.currentTime.toFixed(2); updateEstimates(); });
    $('setEnd').addEventListener('click', () => { $('end').value = state.video.currentTime.toFixed(2); updateEstimates(); });
    $('timeline').addEventListener('input', () => {
      if (state.video.duration) state.video.currentTime = state.video.duration * $('timeline').value / 1000;
    });
    state.video.addEventListener('timeupdate', () => {
      if (state.video.duration) $('timeline').value = Math.round(state.video.currentTime / state.video.duration * 1000);
    });
    document.querySelectorAll('input[type=range]').forEach((r) => {
      const out = r.nextElementSibling;
      if (out && out.tagName === 'OUTPUT') r.addEventListener('input', () => { out.textContent = r.value; });
    });
    document.querySelectorAll('input, select').forEach((el) => el.addEventListener('input', updateEstimates));
    $('encode').addEventListener('click', startEncode);
    $('cancel').addEventListener('click', () => { if (state.token) state.token.cancelled = true; });

    if (typeof CompressionStream === 'undefined') {
      showError('This browser lacks CompressionStream. Use a current Chrome, Edge, Firefox (113+) or Safari (16.4+).');
    }
    applyPresetLock();
    updateEstimates();
  }

  init();
})(globalThis.MV = globalThis.MV || {});
