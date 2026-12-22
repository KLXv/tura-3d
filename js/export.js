// Túra 3D — export.js: deterministic, frame-by-frame video export.
//
// Every frame is rendered from the same T3.Director as the preview (WYSIWYG): the camera, dot, trail and HUD are a
// pure function of video time. For each frame we freeze MapLibre's clock, apply the frame, wait until all imagery and
// terrain for that view is loaded (MapView.settle), copy the WebGL canvas into a 2D canvas, draw the HUD on top and
// hand the canvas to the encoder. The result is independent of machine speed, window size and network hiccups.
//
// Contract notes:
// - Encoder: Mediabunny CanvasSource (WebCodecs) → MP4. Codec picked by Mediabunny from
//   avc → vp9 → av1. A one-frame probe encode (10 s timeout) runs first; if it fails we fall back to MediaRecorder.
//   The real output streams to Blob pieces (StreamTarget, fastStart 'reserve'): low peak memory on phones.
// - Fallback: MediaRecorder on canvas.captureStream(0), resumed for exactly one requested frame per step. Best effort
//   (timing of paused recorders is browser-dependent); the UI tells the user it is lower quality.
// - The export map lives inside `container` under the composed output canvas (both CSS-scaled to fit), so the user
//   sees a live thumbnail of the finished frames while the map stays in the rendered DOM.
// - onProgress({ phase, frame, total, pct /* 0..100 */, etaSec, degradedFrames }).
// - Rejects with DOMException('AbortError') on cancel, T3.UserError (Hungarian) on known failures.
(function () {
  'use strict';

  const T3 = (window.T3 = window.T3 || {});
  const MEDIABUNNY_SRC = 'vendor/mediabunny.min.js';
  const SETTLE_TIMEOUT = 20000; // ms per frame before we accept a partially loaded frame
  const PROBE_TIMEOUT = 10000;

  function supported() {
    const webcodecs = typeof window.VideoEncoder === 'function' && typeof window.VideoFrame === 'function';
    const mediarecorder =
      typeof window.MediaRecorder === 'function' &&
      typeof HTMLCanvasElement !== 'undefined' &&
      typeof HTMLCanvasElement.prototype.captureStream === 'function';
    return { webcodecs, mediarecorder };
  }

  // ---- helpers ----------------------------------------------------------------------------------

  function abortError() {
    return new DOMException('A videókészítés leállt.', 'AbortError');
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) throw abortError();
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * Waits `ms` of real time. A hidden tab stretches setTimeout to ≥ 1 s, which would record every MediaRecorder frame
   * ~30× too long, so there we yield through a MessageChannel (not timer-throttled) until the time is up.
   */
  function realSleep(ms) {
    if (!document.hidden || typeof MessageChannel !== 'function') return sleep(ms);
    const end = performance.now() + ms;
    const ch = new MessageChannel();
    return new Promise((resolve) => {
      ch.port1.onmessage = () => {
        if (performance.now() < end) return ch.port2.postMessage(0);
        ch.port1.close();
        resolve();
      };
      ch.port2.postMessage(0);
    });
  }

  function withTimeout(promise, ms) {
    let id;
    return Promise.race([
      promise,
      new Promise((_, reject) => { id = setTimeout(() => reject(new Error('timeout')), ms); }),
    ]).finally(() => clearTimeout(id));
  }

  /** Races a promise against the abort signal. */
  function abortable(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError());
      const onAbort = () => reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
        (e) => { signal.removeEventListener('abort', onAbort); reject(e); }
      );
    });
  }

  /** ASCII slug for file names: folds Hungarian/Romanian letters (ő, ű, ș, ț …). */
  function slug(s) {
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[ßŁłØøÆæ]/g, (c) => ({ ß: 'ss', Ł: 'L', ł: 'l', Ø: 'O', ø: 'o', Æ: 'AE', æ: 'ae' }[c]))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60)
      .replace(/-+$/g, '');
  }

  function ymd(epochMs, tz) {
    try {
      // en-CA formats as YYYY-MM-DD.
      return new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit' })
        .format(new Date(epochMs));
    } catch (_) {
      return new Date(epochMs).toISOString().slice(0, 10);
    }
  }

  function fileNameFor(track, settings, ext) {
    const parts = [];
    if (track && Number.isFinite(track.t0)) parts.push(ymd(track.t0, (settings && settings.tz) || track.tz));
    parts.push(slug(track && track.name) || 'tura');
    return parts.join('-') + '.' + ext;
  }

  const even = (x) => Math.max(2, Math.round(x / 2) * 2);

  /** Keeps the screen on while rendering; re-acquired when the tab becomes visible again. */
  function wakeLock() {
    let lock = null;
    let active = true;
    const acquire = async () => {
      if (!active || !navigator.wakeLock || document.visibilityState !== 'visible') return;
      try {
        lock = await navigator.wakeLock.request('screen');
      } catch (_) {
        lock = null; // not allowed (e.g. battery saver) — rendering still works
      }
    };
    const onVis = () => { if (document.visibilityState === 'visible') acquire(); };
    document.addEventListener('visibilitychange', onVis);
    acquire();
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVis);
      if (lock) lock.release().catch(() => {});
      lock = null;
    };
  }

  // ---- encoders ---------------------------------------------------------------------------------

  async function loadMediabunny() {
    if (!window.Mediabunny) await T3.loadScript(MEDIABUNNY_SRC);
    if (!window.Mediabunny) throw new T3.UserError('Nem sikerült betölteni a videókészítő részt. Frissítsd az oldalt.');
    return window.Mediabunny;
  }

  function bitrateFor(w, h, fps) {
    const px = w * h;
    const base = px >= 8e6 ? 45e6 : px >= 3.5e6 ? 24e6 : px >= 1.4e6 ? 14e6 : 8e6; // 4K / 1440p-ish / 1080p / light mode
    return Math.round(base * Math.max(1, fps / 30) ** 0.6);
  }

  /**
   * Positional writes → one Blob. Each write becomes its own Blob straight away (so the bytes can leave the JS heap);
   * a later write over an earlier range (the muxer patching headers) replaces those bytes via cheap Blob slices.
   */
  function blobStore() {
    let segs = []; // sorted, non-overlapping { a, b, blob } with blob.size === b - a
    return {
      write(pos, data) {
        const a = pos, b = pos + data.byteLength;
        if (b <= a) return;
        const next = [];
        for (const sg of segs) {
          if (sg.b <= a || sg.a >= b) { next.push(sg); continue; }
          if (sg.a < a) next.push({ a: sg.a, b: a, blob: sg.blob.slice(0, a - sg.a) });
          if (sg.b > b) next.push({ a: b, b: sg.b, blob: sg.blob.slice(b - sg.a) });
        }
        next.push({ a, b, blob: new Blob([data]) });
        next.sort((x, y) => x.a - y.a);
        segs = next;
      },
      blob(type) {
        let at = 0;
        for (const sg of segs) {
          if (sg.a !== at) throw new Error('blobStore: gap at ' + at);
          at = sg.b;
        }
        const out = new Blob(segs.map((sg) => sg.blob), { type });
        segs = [];
        return out;
      },
    };
  }

  /** WebCodecs path. Returns null when no codec is usable (caller falls back). */
  async function createMediabunnyEncoder(canvas, fps, maxPackets) {
    if (!supported().webcodecs) return null;
    let MB;
    try {
      MB = await loadMediabunny();
    } catch (_) {
      return null;
    }
    const w = canvas.width;
    const h = canvas.height;
    let codec = null;
    try {
      codec = await MB.getFirstEncodableVideoCodec(['avc', 'vp9', 'av1'], { width: w, height: h });
    } catch (_) {
      codec = null;
    }
    if (!codec) return null;
    const config = { codec, bitrate: bitrateFor(w, h, fps), keyFrameInterval: 2, latencyMode: 'quality' };

    // Probe: encode one frame end-to-end. Safari has reported support for configs it then fails to encode.
    try {
      await withTimeout((async () => {
        const probeCanvas = document.createElement('canvas');
        probeCanvas.width = w;
        probeCanvas.height = h;
        const pctx = probeCanvas.getContext('2d');
        pctx.fillStyle = '#204030';
        pctx.fillRect(0, 0, w, h);
        const out = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new MB.BufferTarget() });
        const src = new MB.CanvasSource(probeCanvas, config);
        out.addVideoTrack(src, { frameRate: fps });
        await out.start();
        await src.add(0, 1 / fps);
        await out.finalize();
        if (!out.target.buffer || out.target.buffer.byteLength < 100) throw new Error('empty probe');
      })(), PROBE_TIMEOUT);
    } catch (_) {
      return null;
    }

    // Memory: phones (iOS above all) reload the tab when the page runs out of memory, and the old in-memory fast
    // start held every packet plus the finished file plus its Blob copy (~3× the video) at the very end. Now the file
    // streams out in 2 MiB pieces that become Blobs at once (browsers may keep Blob bytes outside the page, Chrome
    // on disk), and 'reserve' keeps the moov box at the front (we know the exact frame count).
    const store = blobStore();
    const target = new MB.StreamTarget(new WritableStream({ write: (c) => store.write(c.position, c.data) }), { chunked: true, chunkSize: 2 * 1024 * 1024 });
    const output = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: 'reserve' }), target });
    const source = new MB.CanvasSource(canvas, config);
    output.addVideoTrack(source, { frameRate: fps, maximumPacketCount: maxPackets });
    await output.start();
    return {
      kind: 'webcodecs',
      mime: 'video/mp4',
      ext: 'mp4',
      add: (i) => source.add(i / fps, 1 / fps),
      async finish() {
        await output.finalize();
        return store.blob('video/mp4');
      },
      async cancel() {
        try { await output.cancel(); } catch (_) { /* already finished or failed */ }
      },
    };
  }

  /** MediaRecorder fallback: resume the recorder for exactly one frame per step. */
  function createRecorderEncoder(canvas, fps) {
    if (!supported().mediarecorder) return null;
    const types = ['video/mp4;codecs=avc1.640028', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    const mime = types.find((t) => MediaRecorder.isTypeSupported(t));
    if (!mime) return null;
    const stream = canvas.captureStream(0);
    const vtrack = stream.getVideoTracks()[0];
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrateFor(canvas.width, canvas.height, fps) });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    let started = false;
    const frameMs = 1000 / fps;
    const base = mime.split(';')[0];
    return {
      kind: 'mediarecorder',
      mime: base,
      ext: base === 'video/mp4' ? 'mp4' : 'webm',
      async add() {
        if (!started) {
          rec.start();
          started = true;
        } else {
          rec.resume();
        }
        if (vtrack.requestFrame) vtrack.requestFrame();
        await realSleep(frameMs);
        rec.pause();
      },
      finish() {
        return new Promise((resolve, reject) => {
          rec.onstop = () => resolve(new Blob(chunks, { type: base }));
          rec.onerror = (e) => reject(e.error || new Error('MediaRecorder error'));
          if (rec.state === 'paused') rec.resume();
          rec.stop();
          vtrack.stop();
        });
      },
      async cancel() {
        try { if (rec.state !== 'inactive') rec.stop(); } catch (_) { /* ignore */ }
        vtrack.stop();
      },
    };
  }

  // ---- main -------------------------------------------------------------------------------------

  async function run(opts) {
    const o = opts || {};
    const { track, settings, format, container, signal } = o;
    const onProgress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
    if (!track || !format || !container) throw new Error('Exporter.run: missing track/format/container');
    throwIfAborted(signal);

    const scale = o.scale > 1 ? 2 : 1;
    const W = even(format.w);
    const H = even(format.h);
    const PW = W * scale;
    const PH = H * scale;
    const fps = settings && settings.fps > 0 ? Math.min(60, Math.round(settings.fps)) : 30;
    const attribution = (T3.ATTRIBUTION[(settings && settings.imagery) || 'sat'] || T3.ATTRIBUTION.sat) +
      (settings && settings.labels ? T3.ATTRIBUTION.labels : '');

    const progress = (p) => {
      try { onProgress(p); } catch (_) { /* UI errors must not kill the render */ }
    };
    progress({ phase: 'prepare', frame: 0, total: 0, pct: 0, etaSec: null, degradedFrames: 0 });

    // Live thumbnail: the export map (W×H CSS px, scaled down) with the composed output canvas on top.
    const cw = container.clientWidth || 320;
    const ch = container.clientHeight || Math.round((cw * H) / W);
    const k = Math.min(cw / W, ch / H);
    const box = document.createElement('div');
    box.style.cssText = `position:relative;overflow:hidden;width:${Math.round(W * k)}px;height:${Math.round(H * k)}px;margin:auto`;
    const stage = document.createElement('div');
    stage.style.cssText = `position:absolute;left:0;top:0;width:${W}px;height:${H}px;transform-origin:0 0;transform:scale(${k});pointer-events:none`;
    const out = document.createElement('canvas');
    out.width = PW;
    out.height = PH;
    out.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';
    out.setAttribute('aria-hidden', 'true');
    box.append(stage, out);
    container.append(box);
    const ctx = out.getContext('2d', { alpha: false });
    ctx.fillStyle = '#0e1311';
    ctx.fillRect(0, 0, PW, PH);

    let mv = null;
    let encoder = null;
    let releaseWake = null;
    let contextLost = false;
    let timeFrozen = false;
    const onLost = (e) => { e.preventDefault(); contextLost = true; };

    try {
      mv = new T3.MapView(stage, {
        interactive: false,
        pixelRatio: scale,
        settings,
        sizeScale: Math.min(W, H) / 1080,
        attributionControl: false,
        lowMemory: !!o.lowMemory,
      });
      await abortable(mv.ready, signal);
      mv.map.getCanvas().addEventListener('webglcontextlost', onLost);
      mv.setTrack(track, o.otherTracks || []);
      mv.applySettings(settings);
      await abortable(T3.Hud.loadFonts ? T3.Hud.loadFonts() : Promise.resolve(), signal);

      const director = new T3.Director(track, settings, { w: W, h: H });
      const total = Math.max(1, Math.ceil(director.duration * fps));

      encoder = await abortable(createMediabunnyEncoder(out, fps, total + 16), signal);
      if (!encoder) encoder = createRecorderEncoder(out, fps);
      if (!encoder) throw new T3.UserError('Ez a böngésző nem tud videót készíteni. Nyisd meg Chrome-ban vagy Safariban.');

      releaseWake = wakeLock();
      ctx.setTransform(scale, 0, 0, scale, 0, 0); // HUD and capture work in output (CSS) pixels

      const BASE = performance.now(); // frozen time must not be earlier than real time (MapLibre placement)
      timeFrozen = true;
      const times = [];
      let degraded = 0;
      let last = performance.now();

      for (let i = 0; i < total; i++) {
        throwIfAborted(signal);
        if (contextLost) {
          throw new T3.UserError('A grafikus kártya leállt videókészítés közben. Zárj be más lapokat, és próbáld újra.');
        }
        maplibregl.setNow(BASE + (i * 1000) / fps);
        const frame = director.frameAt(i / fps);
        mv.applyFrame(frame, { zoomOffset: 0, mode: 'export' });
        const ok = await mv.settle(SETTLE_TIMEOUT, signal); // returns promptly on cancel
        throwIfAborted(signal);
        if (!ok) degraded++;
        mv.capture(ctx, W, H); // same task as the redraw inside capture
        T3.Hud.draw(ctx, W, H, frame, track, settings, { attribution });
        await encoder.add(i);

        const now = performance.now();
        times.push(now - last);
        last = now;
        if (times.length > 30) times.shift();
        const avg = times.reduce((a, b) => a + b, 0) / times.length;
        const done = i + 1;
        progress({
          phase: 'render',
          frame: done,
          total,
          pct: (done / total) * 100,
          etaSec: ((total - done) * avg) / 1000,
          degradedFrames: degraded,
        });
      }

      progress({ phase: 'finish', frame: total, total, pct: 100, etaSec: 0, degradedFrames: degraded });
      // Free the export map (WebGL, tile and terrain caches) before the file is put together: peak memory is here.
      mv.map.getCanvas().removeEventListener('webglcontextlost', onLost);
      mv.destroy();
      mv = null;
      const encoderKind = encoder.kind;
      const blob = await encoder.finish();
      encoder = null;
      return {
        blob,
        mime: blob.type || 'video/mp4',
        ext: /webm/.test(blob.type) ? 'webm' : 'mp4',
        fileName: fileNameFor(track, settings, /webm/.test(blob.type) ? 'webm' : 'mp4'),
        width: PW,
        height: PH,
        durationSec: total / fps,
        degradedFrames: degraded,
        encoder: blob.type && /mp4/.test(blob.type) ? 'mp4' : 'webm',
        encoderKind, // 'webcodecs' | 'mediarecorder': the path actually used (the UI's lower-quality note)
      };
    } catch (err) {
      if (encoder) await encoder.cancel();
      if (signal && signal.aborted) throw abortError();
      throw err;
    } finally {
      if (timeFrozen) maplibregl.restoreNow();
      if (releaseWake) releaseWake();
      if (mv) {
        if (mv.map) mv.map.getCanvas().removeEventListener('webglcontextlost', onLost);
        mv.destroy();
      }
      box.remove();
    }
  }

  T3.Exporter = { supported, run, _slug: slug, _fileNameFor: fileNameFor };
})();
