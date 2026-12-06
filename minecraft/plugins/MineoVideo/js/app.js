// MineoVideo Encoder user interface.
(function (MV) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const MiB = 1024 * 1024;
  const state = { file: null, url: null, video: $('preview'), token: null, downloadUrl: null, clips: [] };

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

  function sanitizeId(value) {
    return (value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 32) || 'video';
  }

  function frameCountOf(clip) {
    return Math.max(1, Math.round((clip.end - clip.start) * clip.fps));
  }

  /** Settings shared by the whole pack. */
  function packSettings() {
    return {
      width: Math.round(num('width', 320)),
      height: Math.round(num('height', 180)),
      maxTexture: parseInt($('maxTexture').value, 10),
    };
  }

  /** Settings of the currently loaded video, as a clip. */
  function currentClip() {
    return {
      file: state.file,
      id: sanitizeId($('videoId').value),
      start: Math.max(0, num('start', 0)),
      end: Math.max(0, num('end', 0)),
      fps: num('fps', 30),
      scaleMode: $('scaleMode').value,
      background: $('background').value,
      crop: { left: num('cropLeft', 0), right: num('cropRight', 0), top: num('cropTop', 0), bottom: num('cropBottom', 0) },
      brightness: num('brightness', 0),
      contrast: num('contrast', 0),
      saturation: num('saturation', 0),
      dither: $('dither').checked,
      dupThreshold: num('dupThreshold', 0),
      fitMode: $('fitMode').value,
      fadeInMs: Math.round(num('fadeIn', 0)),
      fadeOutMs: Math.round(num('fadeOut', 0)),
    };
  }

  function validateClip(clip) {
    const errors = [];
    if (!clip.file) errors.push('Choose a video first.');
    else if (!(clip.end > clip.start)) errors.push('End time must be after the start time.');
    else if (state.video.duration && clip.file === state.file && clip.end > state.video.duration + 0.01) {
      errors.push('End time is past the end of the video.');
    }
    return errors;
  }

  /** The clips that would be encoded right now: the list, or the current video alone. */
  function projectClips() {
    if (state.clips.length) return state.clips;
    return state.file ? [currentClip()] : [];
  }

  function validate() {
    const pack = packSettings();
    const clips = projectClips();
    const errors = [];
    const warnings = [];
    if (pack.width < 16 || pack.height < 16 || pack.width > 1920 || pack.height > 1080) {
      errors.push('Resolution must be between 16×16 and 1920×1080.');
    }
    if (!clips.length) errors.push('Choose a video first.');
    if (!state.clips.length) errors.push(...validateClip(currentClip()).filter((e) => e !== 'Choose a video first.'));
    const ids = clips.map((c) => c.id);
    if (new Set(ids).size !== ids.length) errors.push('Cutscene names must be unique.');
    if (clips.length > MV.mvtx.MAX_VIDEOS) errors.push(`At most ${MV.mvtx.MAX_VIDEOS} cutscenes per pack.`);
    let ticks = 0;
    try {
      const starts = MV.encoder.allocateTimeline(clips);
      if (clips.length) {
        const last = clips[clips.length - 1];
        ticks = starts[starts.length - 1] + frameCountOf(last) / last.fps * 20;
      }
    } catch (e) {
      errors.push(e.message);
    }
    if (!/^[a-z0-9_-]+$/.test($('videoId').value)) warnings.push('Names may only use a-z, 0-9, _ and -; it will be sanitised.');
    const frames = clips.reduce((n, c) => n + frameCountOf(c), 0);
    const fit = MV.mvtx.maxFramesThatFit(pack.width, pack.height, pack.maxTexture);
    if (frames > fit) {
      warnings.push(`Only ${fit} unique frames fit in a ${pack.maxTexture} texture at ${pack.width}×${pack.height}. ` +
        'Encoding fails unless duplicate removal saves enough – lower the resolution, FPS or total length.');
    }
    if (clips.some((c) => c.fps > 30)) warnings.push('60 FPS is experimental: it doubles memory and only helps on clients rendering ≥ 60 FPS.');
    if (pack.maxTexture > 8192) warnings.push('16384 textures fail to load on GPUs that do not support them (many laptops).');
    if (pack.width % 4 !== 0) warnings.push('Widths that are multiples of 4 waste no texture space.');
    return { errors, warnings, frames, ticks, fit, pack, clips };
  }

  function updateEstimates() {
    const { errors, warnings, frames, ticks, fit, pack, clips } = validate();
    const seconds = clips.reduce((n, c) => n + frameCountOf(c) / c.fps, 0);
    $('estFrames').textContent = clips.length ? `${frames} (${seconds.toFixed(1)} s, ${clips.length} cutscene${clips.length > 1 ? 's' : ''})` : '–';
    let layout = null;
    try {
      if (frames) layout = MV.mvtx.planLayout(pack.width, pack.height, frames, frames, Math.max(1, clips.length), pack.maxTexture);
    } catch (e) {
      layout = null;
    }
    $('estAtlas').textContent = layout ? `${layout.width} × ${layout.height}` : (frames ? 'does not fit' : '–');
    $('estVram').textContent = layout ? formatBytes(layout.vramBytes) : '–';
    $('estRaw').textContent = formatBytes(pack.width * pack.height * 4 * frames);
    const packGuess = clips.reduce((n, c) => n + frameCountOf(c) * pack.width * pack.height * (c.dither ? 0.75 : 0.45), 0);
    $('estPack').textContent = frames ? '~' + formatBytes(packGuess) : '–';
    const maxFps = clips.length ? Math.max(...clips.map((c) => c.fps)) : num('fps', 30);
    $('estPlay').textContent = `≤ ${maxFps} (min of encoded and client FPS)`;
    $('estTimeline').textContent = `${(ticks / 20 / 60).toFixed(1)} of 20 min`;
    $('estCapacity').textContent = `${Math.max(0, fit - frames)} frames (${(Math.max(0, fit - frames) / maxFps).toFixed(0)} s @ ${maxFps} FPS)`;
    if (layout && layout.vramBytes > 256 * MiB) warnings.push(`GPU memory ${formatBytes(layout.vramBytes)} is high; low-end clients may struggle.`);
    if (packGuess > 200 * MiB) warnings.push('The pack may approach the 250 MiB download limit of 1.18+ clients.');

    const list = $('warnings');
    list.replaceChildren();
    errors.forEach((t) => { const li = document.createElement('li'); li.className = 'err'; li.textContent = t; list.append(li); });
    warnings.forEach((t) => { const li = document.createElement('li'); li.textContent = t; list.append(li); });
    const busy = state.token !== null;
    $('encode').disabled = errors.length > 0 || busy;
    $('encode').textContent = state.clips.length > 1 ? `Encode pack (${state.clips.length} cutscenes)` : 'Encode pack';
    $('addClip').disabled = busy || !state.file || validateClip(currentClip()).length > 0;
    $('clearClips').disabled = busy || !state.clips.length;
  }

  function renderClips() {
    const list = $('clipList');
    list.replaceChildren();
    $('clipEmpty').hidden = state.clips.length > 0;
    let starts = [];
    try {
      starts = MV.encoder.allocateTimeline(state.clips);
    } catch (e) {
      starts = [];
    }
    state.clips.forEach((clip, i) => {
      const li = document.createElement('li');
      const row = document.createElement('div');
      const name = document.createElement('b');
      name.textContent = clip.id;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'ghost';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        state.clips.splice(i, 1);
        renderClips();
        updateEstimates();
      });
      row.append(name, remove);
      const info = document.createElement('small');
      const secs = frameCountOf(clip) / clip.fps;
      info.textContent = `${clip.file.name} · ${clip.start.toFixed(2)}–${clip.end.toFixed(2)} s · ${secs.toFixed(1)} s @ ${clip.fps} FPS` +
        (starts.length ? ` · ticks ${starts[i]}–${Math.ceil(starts[i] + secs * 20)}` : '');
      li.append(row, info);
      list.append(li);
    });
  }

  function addCurrentClip() {
    const clip = currentClip();
    const errors = validateClip(clip);
    if (errors.length) {
      showError(errors[0]);
      return;
    }
    let id = clip.id;
    let n = 2;
    while (state.clips.some((c) => c.id === id)) id = `${clip.id.slice(0, 29)}_${n++}`;
    clip.id = id;
    state.clips.push(clip);
    hideError();
    renderClips();
    updateEstimates();
  }

  async function estimateSourceFps(video) {
    if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) return null;
    return new Promise((resolve) => {
      const times = [];
      let handle = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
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
      video.play().catch(() => finish());
      setTimeout(finish, 2500);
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
    $('videoId').value = sanitizeId(file.name.replace(/\.[^.]+$/, ''));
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

  function setBusy(busy) {
    document.querySelectorAll('.settings input, .settings select, .source input, .source button').forEach((el) => { el.disabled = busy; });
    $('cancel').disabled = !busy;
    if (!busy) applyPresetLock();
  }

  async function startEncode() {
    const { errors, pack } = validate();
    if (errors.length) return;
    const clips = projectClips().map((c) => (c.file === state.file && !state.clips.length ? { ...c, video: state.video } : c));
    hideError();
    $('download').hidden = true;
    if (state.downloadUrl) URL.revokeObjectURL(state.downloadUrl);
    state.token = { cancelled: false };
    setBusy(true);
    updateEstimates();
    try {
      const result = await MV.encoder.encodeProject({ clips, ...pack }, {
        onProgress: (p) => {
          $('bar').style.width = (p.fraction * 100).toFixed(1) + '%';
          $('stStage').textContent = p.stage;
          $('stFrames').textContent = `${p.done} / ${p.total}`;
          $('stDups').textContent = String(p.duplicates);
          $('stElapsed').textContent = formatTime(p.elapsedMs);
          if (p.fraction > 0 && p.fraction < 1) $('stEta').textContent = formatTime(p.elapsedMs / p.fraction - p.elapsedMs);
          if (p.stage.startsWith('Cutscene')) $('stSpeed').textContent = (p.done / (p.elapsedMs / 1000)).toFixed(1) + ' frames/s';
        },
      }, state.token);
      state.downloadUrl = URL.createObjectURL(result.zip);
      const link = $('downloadLink');
      link.href = state.downloadUrl;
      link.download = clips.length > 1 ? `MineoVideo-pack-${clips.length}-cutscenes.zip` : `MineoVideo-${clips[0].id}.zip`;
      $('outSize').textContent = formatBytes(result.zip.size);
      $('outAtlas').textContent = `${result.layout.width} × ${result.layout.height} (${formatBytes(result.atlasBytes)} compressed)`;
      $('outVram').textContent = formatBytes(result.layout.vramBytes);
      $('outUnique').textContent = `${result.uniqueFrames} of ${result.frameCount} (${result.duplicates} duplicates removed)`;
      $('outExtract').textContent = result.extraction === 'playback'
        ? `playback capture, ${result.missedSourceFrames} source frames missed`
        : 'seek per frame (browser lacks requestVideoFrameCallback)';
      $('outSha').textContent = result.sha1 || 'unavailable (needs a secure context)';
      const commands = $('playCommands');
      commands.replaceChildren();
      result.metadata.videos.forEach((v) => {
        const li = document.createElement('li');
        const code = document.createElement('code');
        code.textContent = `/mvpoc play ${v.id}`;
        li.append(code, ` – ${v.durationSeconds.toFixed(1)} s, ticks ${v.startTick}–${Math.ceil(v.startTick + v.durationSeconds * 20)}`);
        commands.append(li);
      });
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
      setBusy(false);
      updateEstimates();
    }
  }

  function applyPresetLock() {
    const custom = $('preset').value === 'custom';
    const locked = state.clips.length > 0;
    $('width').disabled = !custom || locked;
    $('height').disabled = !custom || locked;
    $('preset').disabled = locked;
    $('maxTexture').disabled = false;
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
    $('addClip').addEventListener('click', () => { addCurrentClip(); applyPresetLock(); });
    $('clearClips').addEventListener('click', () => {
      state.clips = [];
      renderClips();
      applyPresetLock();
      updateEstimates();
    });
    $('encode').addEventListener('click', startEncode);
    $('cancel').addEventListener('click', () => { if (state.token) state.token.cancelled = true; });

    if (typeof CompressionStream === 'undefined') {
      showError('This browser lacks CompressionStream. Use a current Chrome, Edge, Firefox (113+) or Safari (16.4+).');
    }
    renderClips();
    applyPresetLock();
    updateEstimates();
  }

  init();
})(globalThis.MV = globalThis.MV || {});
