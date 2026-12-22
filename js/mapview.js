// js/mapview.js — T3.MapView (3D satellite map, route trail, moving marker) and T3.sampleElevation (DEM lookup).
//
// Contract notes:
// - Extra opts: `sizeScale` (default 1) multiplies every line width, circle radius and marker image size; the exporter
//   passes min(out.w, out.h) / 1080. `setSizeScale(s)` changes it later (e.g. when the preview frame is resized).
// - `applyFrame(frame, { mode })`: preview and export run the same code path (identical pixels for identical frames);
//   `mode` is accepted for the contract but nothing depends on it.
// - Terrain clearance reads elevations from our own Terrarium tile cache (prefetched around the route in setTrack, z ≤ 12)
//   instead of map.queryTerrainElevation: the camera position is usually behind the visible area, where MapLibre has no
//   DEM tile and silently answers 0; the cache is also independent of which map tiles happen to be loaded, so preview and
//   export pick the same pitch. Falls back to queryTerrainElevation where the cache has no tile. settle() waits (within its
//   timeout) for that prefetch, so every exported frame uses the complete cache.
// - centerClampedToGround stays true in preview and export: the director supplies lon/lat only and MapLibre puts the
//   centre on the terrain surface, which keeps preview and export framing identical.
// - Layer additions beyond the spec list: a background layer (dark green while imagery loads) and a 'head-casing' layer
//   so the partial head chunk has the same dark outline as the finished chunks. The full route ('route-ahead') is drawn
//   from its own single-feature source so its semi-transparent line never doubles up where chunks meet.
// - Waypoint labels need glyphs from tiles.openfreemap.org; if that host is unreachable the dots still render.
// - Tile load failures never reach the console: they are counted in `tileErrors` (export can mention degraded imagery).
// - T3.sampleElevation picks the highest zoom ≤ 12 that keeps the request at ≤ 40 tiles, returns NaN for points whose tile
//   failed, and rejects (plain Error, no console output) only when no point could be sampled.
(function () {
  'use strict';

  const T3 = (window.T3 = window.T3 || {});

  // ---------------------------------------------------------------------------------------------------------------
  // Tile sources
  // Satellite + label sources come from T3.imagery (core.js): Esri with a key, or the free EOX layer.
  const satSource = () => { const p = T3.imagery.spec; return { type: 'raster', tiles: p.sat.tiles, tileSize: p.sat.tileSize, maxzoom: p.sat.maxzoom }; };
  // Place names: OpenStreetMap vector tiles drawn as upright text, Hungarian name first (Esri's label tiles are
  // pictures: Romanian names only, and they get smeared over the terrain). Source and layers exist only while on.
  const URL_NAMES = 'https://tiles.openfreemap.org/planet';
  // Tile answers that mean "the key no longer works" (invalid/expired token, quota used up, forbidden).
  const KEY_FAIL_STATUS = [401, 403, 429, 498, 499];
  const URL_TOPO = ['a', 'b', 'c'].map((s) => 'https://' + s + '.tile.opentopomap.org/{z}/{x}/{y}.png');
  const URL_DEM = 'https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png';
  const URL_GLYPHS = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
  const LABEL_FONT = ['Noto Sans Bold'];

  const EARTH_CIRC = 40075016.686; // m, equatorial circumference used by web mercator
  const EARTH_R = 6371008.8;
  const CLEARANCE_M = 60; // minimum camera height above (exaggerated) terrain
  const MIN_PITCH = 0;
  const EMPTY_FC = { type: 'FeatureCollection', features: [] };
  const EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji","Segoe UI Symbol",sans-serif';

  // ---------------------------------------------------------------------------------------------------------------
  // Terrarium DEM tile cache, shared by T3.sampleElevation and the camera-clearance check.
  // Entry: { promise: Promise<Float32Array|null>, data: Float32Array|null }. Failed tiles are dropped so they retry later.
  const DEM_TILE = 256;
  const DEM_CACHE_MAX = 96; // 256 KB each
  const DEM_TIMEOUT_MS = 15000;
  const DEM_PARALLEL = 6;
  const demCache = new Map();

  function demKey(z, x, y) {
    return z + '/' + x + '/' + y;
  }

  /** Fractional tile coordinates of lon/lat at zoom z (256-px Terrarium tiles). */
  function tileCoord(lon, lat, z) {
    const n = 2 ** z;
    const latR = (Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180;
    return {
      x: ((lon + 180) / 360) * n,
      y: ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n,
    };
  }

  function getPixels(bitmap) {
    const w = bitmap.width;
    const h = bitmap.height;
    let canvas;
    if (typeof OffscreenCanvas === 'function') canvas = new OffscreenCanvas(w, h);
    else canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, w, h).data;
  }

  async function loadDemTile(z, x, y) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), DEM_TIMEOUT_MS) : 0;
    try {
      const url = URL_DEM.replace('{z}', z).replace('{x}', x).replace('{y}', y);
      const res = await fetch(url, { mode: 'cors', signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) return null;
      const bitmap = await createImageBitmap(await res.blob());
      const px = getPixels(bitmap);
      if (bitmap.close) bitmap.close();
      const out = new Float32Array(DEM_TILE * DEM_TILE);
      for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = px[j] * 256 + px[j + 1] + px[j + 2] / 256 - 32768;
      return out;
    } catch (e) {
      return null; // offline, blocked or timed out: callers treat the tile as missing
    } finally {
      clearTimeout(timer);
    }
  }

  /** Returns the cache entry for a tile, starting the download if needed. */
  function demTile(z, x, y) {
    const key = demKey(z, x, y);
    let entry = demCache.get(key);
    if (entry) {
      demCache.delete(key); // refresh LRU position
      demCache.set(key, entry);
      return entry;
    }
    entry = { promise: null, data: null };
    entry.promise = loadDemTile(z, x, y).then((data) => {
      if (data) entry.data = data;
      else if (demCache.get(key) === entry) demCache.delete(key);
      return data;
    });
    demCache.set(key, entry);
    if (demCache.size > DEM_CACHE_MAX) {
      for (const [k, e] of demCache) {
        if (demCache.size <= DEM_CACHE_MAX) break;
        if (e.data) demCache.delete(k); // only evict finished tiles; in-flight ones finish first
      }
    }
    return entry;
  }

  /** Runs async jobs with at most `limit` in flight. Jobs never reject (loadDemTile swallows errors). */
  async function runLimited(jobs, limit) {
    let next = 0;
    async function worker() {
      while (next < jobs.length) await jobs[next++]();
    }
    const workers = [];
    for (let i = 0; i < Math.min(limit, jobs.length); i++) workers.push(worker());
    await Promise.all(workers);
  }

  /** Bilinear sample of a decoded tile at fractional tile coords (tx, ty) inside tile (x, y). */
  function sampleTile(data, tx, ty, x, y) {
    const px = Math.max(0, Math.min(DEM_TILE - 1, (tx - x) * DEM_TILE - 0.5));
    const py = Math.max(0, Math.min(DEM_TILE - 1, (ty - y) * DEM_TILE - 0.5));
    const x0 = Math.floor(px);
    const y0 = Math.floor(py);
    const x1 = Math.min(DEM_TILE - 1, x0 + 1);
    const y1 = Math.min(DEM_TILE - 1, y0 + 1);
    const fx = px - x0;
    const fy = py - y0;
    const a = data[y0 * DEM_TILE + x0] * (1 - fx) + data[y0 * DEM_TILE + x1] * fx;
    const b = data[y1 * DEM_TILE + x0] * (1 - fx) + data[y1 * DEM_TILE + x1] * fx;
    return a * (1 - fy) + b * fy;
  }

  /** Synchronous DEM lookup from already-decoded tiles; NaN when the tile is not in the cache (yet). */
  function demLookup(lon, lat, z) {
    const c = tileCoord(lon, lat, z);
    const x = Math.floor(c.x);
    const y = Math.floor(c.y);
    const entry = demCache.get(demKey(z, x, y));
    return entry && entry.data ? sampleTile(entry.data, c.x, c.y, x, y) : NaN;
  }

  /** Tile keys covering a lon/lat box at zoom z, as [x, y] pairs. */
  function tilesForBox(minLon, minLat, maxLon, maxLat, z) {
    const a = tileCoord(minLon, maxLat, z);
    const b = tileCoord(maxLon, minLat, z);
    const max = 2 ** z - 1;
    const out = [];
    for (let y = Math.max(0, Math.floor(a.y)); y <= Math.min(max, Math.floor(b.y)); y++) {
      for (let x = Math.max(0, Math.floor(a.x)); x <= Math.min(max, Math.floor(b.x)); x++) out.push([x, y]);
    }
    return out;
  }

  /**
   * Elevation (m above sea level, not exaggerated) for each point, from AWS Terrarium tiles.
   * Uses the highest zoom ≤ 12 that needs at most 40 tiles. Points in tiles that failed get NaN.
   */
  T3.sampleElevation = async function sampleElevation(lons, lats) {
    const n = Math.min(lons.length, lats.length);
    const out = new Float64Array(n).fill(NaN);
    if (!n) return out;
    let z = 12;
    let keys;
    for (; z >= 6; z--) {
      keys = new Map();
      for (let i = 0; i < n && keys.size <= 40; i++) {
        if (!Number.isFinite(lons[i]) || !Number.isFinite(lats[i])) continue;
        const c = tileCoord(lons[i], lats[i], z);
        const x = Math.floor(c.x);
        const y = Math.floor(c.y);
        keys.set(demKey(z, x, y), [x, y]);
      }
      if (keys.size <= 40) break;
    }
    const zoom = Math.max(z, 6);
    const jobs = [];
    for (const [x, y] of keys.values()) jobs.push(() => demTile(zoom, x, y).promise);
    await runLimited(jobs, DEM_PARALLEL);
    let found = 0;
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(lons[i]) || !Number.isFinite(lats[i])) continue;
      const v = demLookup(lons[i], lats[i], zoom);
      if (Number.isFinite(v)) {
        out[i] = v;
        found++;
      }
    }
    if (!found) throw new Error('DEM unavailable');
    return out;
  };

  // ---------------------------------------------------------------------------------------------------------------
  // Marker images (drawn on a 2D canvas, added with addImage so they are part of the WebGL frame).

  function newCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    return c;
  }

  function imageDataOf(canvas) {
    return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  }

  /**
   * Round white badge with the emoji glyph and a small pointer underneath (a pin floating above the dot).
   * Geometry in CSS px (× sizeScale); pr = raster pixel ratio for crispness.
   */
  function drawBadge(glyph, s, pr) {
    const r = 22 * s; // 44 px circle
    const tip = 7 * s; // pointer height below the circle
    const pad = 6 * s; // room for the shadow
    const w = 2 * (r + pad);
    const h = 2 * r + tip + 2 * pad;
    const c = newCanvas(w * pr, h * pr);
    const ctx = c.getContext('2d');
    ctx.scale(pr, pr);
    const cx = w / 2;
    const cy = pad + r;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.38)';
    ctx.shadowBlur = 5 * s;
    ctx.shadowOffsetY = 1.5 * s;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.moveTo(cx - 7 * s, cy + r - 2.5 * s);
    ctx.lineTo(cx, cy + r + tip);
    ctx.lineTo(cx + 7 * s, cy + r - 2.5 * s);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    // Emoji, centred on its real ink box (emoji fonts have uneven side bearings).
    ctx.font = Math.round(27 * s) + 'px ' + EMOJI_FONT;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    const m = ctx.measureText(glyph);
    const L = m.actualBoundingBoxLeft || 0;
    const R = m.actualBoundingBoxRight || m.width;
    const A = m.actualBoundingBoxAscent || 27 * s * 0.8;
    const D = m.actualBoundingBoxDescent || 0;
    ctx.fillText(glyph, cx - (R - L) / 2, cy + (A - D) / 2);
    // Anchor 'bottom' puts the image bottom on the dot; lift it so the pointer tip touches the dot's rim.
    return { data: imageDataOf(c), pr, liftPx: 10 * s - pad };
  }

  /** Start marker: white disc with a green core. */
  function drawStart(s, pr) {
    const r = 9 * s;
    const pad = 4 * s;
    const size = 2 * (r + pad);
    const c = newCanvas(size * pr, size * pr);
    const ctx = c.getContext('2d');
    ctx.scale(pr, pr);
    const m = size / 2;
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = 3 * s;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(m, m, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = '#21b357';
    ctx.beginPath();
    ctx.arc(m, m, r - 3 * s, 0, Math.PI * 2);
    ctx.fill();
    return imageDataOf(c);
  }

  /** Finish marker: chequered disc with a white rim. */
  function drawFinish(s, pr) {
    const r = 10 * s;
    const pad = 4 * s;
    const size = 2 * (r + pad);
    const c = newCanvas(size * pr, size * pr);
    const ctx = c.getContext('2d');
    ctx.scale(pr, pr);
    const m = size / 2;
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = 3 * s;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(m, m, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    const ri = r - 2.5 * s;
    ctx.save();
    ctx.beginPath();
    ctx.arc(m, m, ri, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(m - ri, m - ri, 2 * ri, 2 * ri);
    ctx.fillStyle = '#16181a';
    const cell = (2 * ri) / 4;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        if ((gx + gy) % 2) ctx.fillRect(m - ri + gx * cell, m - ri + gy * cell, cell, cell);
      }
    }
    ctx.restore();
    return imageDataOf(c);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // settle() waiting. Hidden tabs slow chained setTimeouts to 1/s (and to 1/min after 5 min), which would stall an
  // export left in the background. So in a hidden tab settle() also wakes on map data/error events (tile loads arrive
  // from network and worker messages, which are not throttled), and every timer wake-up hops through a MessageChannel,
  // so the next timer is not created inside a timer task and the timer nesting level never grows.
  const PROGRESS_EVENTS = ['data', 'dataabort', 'error'];
  const hopQueue = [];
  let hopChannel = null;

  function hop(fn) {
    if (typeof MessageChannel !== 'function') return fn();
    if (!hopChannel) {
      hopChannel = new MessageChannel();
      hopChannel.port1.onmessage = () => { for (const f of hopQueue.splice(0)) f(); };
    }
    hopQueue.push(fn);
    hopChannel.port2.postMessage(0);
  }

  /** Resolves when `promise` (optional) settles, after `ms`, or on abort — whichever comes first. Never rejects. */
  function waitFor(promise, ms, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) return resolve();
      let id = 0;
      const finish = () => {
        clearTimeout(id);
        if (signal) signal.removeEventListener('abort', finish);
        resolve();
      };
      if (signal) signal.addEventListener('abort', finish);
      id = setTimeout(() => hop(finish), ms);
      if (promise) Promise.resolve(promise).then(finish, finish);
    });
  }

  /**
   * Resolves after `ms` or on abort; in a hidden tab also on the next map data/error event. (A visible tab keeps the
   * plain ≤ 16 ms pacing, so a burst of tile events does not trigger a full redraw per tile.)
   */
  function waitForProgress(map, ms, signal) {
    if (!document.hidden) return waitFor(null, ms, signal);
    let onEvent = null;
    const events = new Promise((resolve) => {
      onEvent = resolve;
      for (const ev of PROGRESS_EVENTS) map.on(ev, onEvent);
    });
    return waitFor(events, ms, signal).then(() => {
      for (const ev of PROGRESS_EVENTS) map.off(ev, onEvent);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Settings helpers

  function fullSettings(settings) {
    const base = T3.DEFAULT_SETTINGS || {};
    const s = Object.assign({}, base, settings || {});
    s.show = Object.assign({}, base.show || {}, (settings && settings.show) || {});
    return s;
  }

  function colorHex(id) {
    const c = (T3.COLORS || []).find((x) => x.id === id);
    if (c) return c.hex;
    return typeof id === 'string' && /^#[0-9a-f]{6}$/i.test(id) ? id : '#ff5a1f';
  }

  function iconGlyph(id) {
    const ic = (T3.ICONS || []).find((x) => x.id === id);
    return ic ? ic.glyph : null;
  }

  /** Width that grows with zoom: `w12` at z12 and below, `w16` at z16 and above (× s). */
  function zoomWidth(w12, w16, s) {
    return ['interpolate', ['linear'], ['zoom'], 12, w12 * s, 16, w16 * s];
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Style (built in code, no remote style JSON)

  function buildStyle(settings) {
    const raster = (tiles, maxzoom, attribution) => ({ type: 'raster', tiles, tileSize: 256, maxzoom, attribution });
    const geo = () => ({ type: 'geojson', data: EMPTY_FC });
    const rasterPaint = { 'raster-fade-duration': 0 };
    const vis = (on) => (on ? 'visible' : 'none');
    return {
      version: 8,
      glyphs: URL_GLYPHS,
      // No style transitions: paint/sky changes must apply in the very next frame (export freezes the clock).
      transition: { duration: 0, delay: 0 },
      sources: {
        sat: satSource(),
        topo: raster(URL_TOPO, 17, '© OpenStreetMap, SRTM, © OpenTopoMap (CC-BY-SA)'),
        dem: { type: 'raster-dem', tiles: [URL_DEM], tileSize: 256, maxzoom: 15, encoding: 'terrarium', attribution: 'Mapzen/AWS Terrain Tiles' },
        others: geo(),
        'route-full': geo(),
        route: geo(),
        head: geo(),
        stops: geo(),
        markers: geo(),
        wpts: geo(),
        dot: geo(),
      },
      terrain: { source: 'dem', exaggeration: settings.exaggeration },
      sky: {
        'sky-color': '#7fb2e5',
        'horizon-color': '#e3ecf3',
        'fog-color': '#dde6ec',
        'sky-horizon-blend': 0.6,
        'horizon-fog-blend': 0.6,
        'fog-ground-blend': 0.88,
        'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 10, 1, 12, 0],
      },
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': '#24302a' } },
        { id: 'sat', type: 'raster', source: 'sat', layout: { visibility: vis(settings.imagery !== 'topo') }, paint: rasterPaint },
        { id: 'topo', type: 'raster', source: 'topo', layout: { visibility: vis(settings.imagery === 'topo') }, paint: rasterPaint },
      ],
    };
  }

  /** Data layers on top of the imagery; paint values depend on colour, icon and size scale. */
  function dataLayers(settings, s, badgeLift) {
    const color = colorHex(settings.color);
    const isWhite = color.toLowerCase() === '#ffffff';
    const glyph = iconGlyph(settings.icon);
    const done = ['boolean', ['feature-state', 'done'], false];
    const round = { 'line-cap': 'round', 'line-join': 'round' };
    const show = (on) => (on ? 'visible' : 'none');
    const dotR = (glyph ? 7 : 10) * s;
    return [
      {
        id: 'others', type: 'line', source: 'others', layout: round,
        paint: { 'line-color': '#ffffff', 'line-opacity': 0.35, 'line-width': 2 * s, 'line-dasharray': [2, 2] },
      },
      {
        id: 'route-ahead', type: 'line', source: 'route-full',
        layout: Object.assign({ visibility: show(settings.showAhead !== false) }, round),
        // A white trail would vanish against a white "ahead" line, so dim the ahead line in that case.
        paint: { 'line-color': '#ffffff', 'line-opacity': isWhite ? 0.4 : 0.8, 'line-width': zoomWidth(2, 3.5, s) },
      },
      {
        id: 'route-casing', type: 'line', source: 'route', layout: round,
        paint: { 'line-color': '#000000', 'line-opacity': ['case', done, 0.45, 0], 'line-width': zoomWidth(7.5, 11, s) },
      },
      {
        id: 'head-casing', type: 'line', source: 'head', layout: round,
        paint: { 'line-color': '#000000', 'line-opacity': 0.45, 'line-width': zoomWidth(7.5, 11, s) },
      },
      {
        id: 'route-done', type: 'line', source: 'route', layout: round,
        paint: { 'line-color': color, 'line-opacity': ['case', done, 1, 0], 'line-width': zoomWidth(3.5, 7, s) },
      },
      {
        id: 'head', type: 'line', source: 'head', layout: round,
        paint: { 'line-color': color, 'line-width': zoomWidth(3.5, 7, s) },
      },
      {
        id: 'stops', type: 'circle', source: 'stops',
        layout: { visibility: show(settings.show.stops !== false) },
        paint: {
          'circle-radius': 4 * s, 'circle-color': '#ffffff', 'circle-stroke-color': 'rgba(0,0,0,0.55)', 'circle-stroke-width': 1.5 * s,
          'circle-pitch-alignment': 'viewport', 'circle-pitch-scale': 'viewport',
        },
      },
      {
        id: 'markers', type: 'symbol', source: 'markers',
        layout: {
          'icon-image': ['get', 'kind'], 'symbol-sort-key': ['get', 'order'],
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
          'icon-pitch-alignment': 'viewport', 'icon-rotation-alignment': 'viewport',
        },
      },
      {
        id: 'wpts', type: 'circle', source: 'wpts',
        paint: {
          'circle-radius': 5.5 * s, 'circle-color': '#ffd400', 'circle-stroke-color': 'rgba(0,0,0,0.7)', 'circle-stroke-width': 1.5 * s,
          'circle-pitch-alignment': 'viewport', 'circle-pitch-scale': 'viewport',
        },
      },
      {
        id: 'wpt-labels', type: 'symbol', source: 'wpts',
        layout: {
          'text-field': ['get', 'name'], 'text-font': LABEL_FONT, 'text-size': 15 * s,
          'text-anchor': 'bottom', 'text-offset': [0, -0.7], 'text-max-width': 12,
          'text-pitch-alignment': 'viewport', 'text-rotation-alignment': 'viewport',
        },
        paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.8)', 'text-halo-width': 1.6 * s },
      },
      {
        // Pulse lives in the dot feature's `p` property (0..1), so no paint update is needed per frame.
        id: 'dot-halo', type: 'circle', source: 'dot',
        paint: {
          'circle-radius': ['*', s, ['+', 14, ['*', 10, ['get', 'p']]]],
          'circle-color': color,
          'circle-opacity': ['*', 0.35, ['-', 1, ['get', 'p']]],
          'circle-pitch-alignment': 'viewport', 'circle-pitch-scale': 'viewport',
        },
      },
      {
        id: 'dot', type: 'circle', source: 'dot',
        paint: {
          'circle-radius': dotR, 'circle-color': color, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 * s,
          'circle-pitch-alignment': 'viewport', 'circle-pitch-scale': 'viewport',
        },
      },
      {
        id: 'dot-icon', type: 'symbol', source: 'dot',
        layout: {
          visibility: show(!!glyph),
          'icon-image': 'badge', 'icon-anchor': 'bottom', 'icon-offset': [0, -badgeLift],
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
          'icon-pitch-alignment': 'viewport', 'icon-rotation-alignment': 'viewport',
        },
      },
    ];
  }

  // ---------------------------------------------------------------------------------------------------------------
  // GeoJSON builders (loops only: tracks can have 100k+ points)

  function lineCoords(track, a, b) {
    const out = new Array(b - a + 1);
    for (let i = a; i <= b; i++) out[i - a] = [track.lon[i], track.lat[i]];
    return out;
  }

  /** Index ranges [a, b] of the track's segments (seg[i] = 1 starts a new segment). */
  function segmentRanges(track) {
    const out = [];
    let a = 0;
    for (let i = 1; i < track.n; i++) {
      if (track.seg && track.seg[i]) {
        out.push([a, i - 1]);
        a = i;
      }
    }
    out.push([a, track.n - 1]);
    return out;
  }

  function multiLine(track) {
    const lines = [];
    for (const [a, b] of segmentRanges(track)) if (b > a) lines.push(lineCoords(track, a, b));
    return { type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } };
  }

  /** Cuts the route into chunks of ~40–80 points that never cross a segment break; consecutive chunks share a vertex. */
  function buildChunks(track) {
    const size = Math.max(40, Math.min(80, Math.ceil(track.n / 400)));
    const starts = [];
    const ends = [];
    for (const [a, b] of segmentRanges(track)) {
      for (let s = a; s < b; s += size) {
        starts.push(s);
        ends.push(Math.min(b, s + size));
      }
    }
    const features = new Array(starts.length);
    for (let k = 0; k < starts.length; k++) {
      features[k] = { type: 'Feature', id: k, properties: {}, geometry: { type: 'LineString', coordinates: lineCoords(track, starts[k], ends[k]) } };
    }
    return { start: Int32Array.from(starts), end: Int32Array.from(ends), fc: { type: 'FeatureCollection', features } };
  }

  /** Settlement, peak and lake names. `name:hu` when OSM has it, else the local name; "A;B" lists keep the first. */
  function nameLayers(s) {
    const raw = ['coalesce', ['get', 'name:hu'], ['get', 'name:latin'], ['get', 'name'], ''];
    const text = ['let', 'n', raw, 'k', ['index-of', ';', raw], ['case', ['>', ['var', 'k'], 0], ['slice', ['var', 'n'], 0, ['var', 'k']], ['var', 'n']]];
    const layer = (id, sourceLayer, filter, size, color, extra) => ({
      id, type: 'symbol', source: 'names', 'source-layer': sourceLayer, filter,
      layout: Object.assign({
        'text-field': text, 'text-font': LABEL_FONT, 'text-size': size, 'text-max-width': 9, 'text-padding': 6 * s,
        'text-pitch-alignment': 'viewport', 'text-rotation-alignment': 'viewport', 'symbol-sort-key': ['coalesce', ['get', 'rank'], 99],
      }, extra),
      paint: { 'text-color': color, 'text-halo-color': 'rgba(0,0,0,0.8)', 'text-halo-width': 2 * s },
    });
    const cls = ['get', 'class'];
    return [
      layer('names-peak', 'mountain_peak', ['<=', ['coalesce', ['get', 'rank'], 99], 1], 28 * s, '#f3e3b5', { 'text-anchor': 'bottom' }),
      layer('names-water', 'water_name', ['all', ['==', ['geometry-type'], 'Point'], ['==', cls, 'lake']], 28 * s, '#cfe6ff'),
      layer('names-place', 'place', ['match', cls, ['city', 'town', 'village', 'hamlet'], true, false],
        ['match', cls, 'city', 46 * s, 'town', 42 * s, 'village', 35 * s, 29 * s], '#ffffff',
        { 'symbol-sort-key': ['+', ['match', cls, 'city', 0, 'town', 100, 'village', 200, 300], ['coalesce', ['get', 'rank'], 99]] }),
    ];
  }

  function pointFC(items) {
    return {
      type: 'FeatureCollection',
      features: items.map((it) => ({ type: 'Feature', properties: it.props || {}, geometry: { type: 'Point', coordinates: [it.lon, it.lat] } })),
    };
  }

  // ---------------------------------------------------------------------------------------------------------------

  T3.MapView = class MapView {
    constructor(container, opts) {
      const o = opts || {};
      this._settings = fullSettings(o.settings);
      this._sizeScale = o.sizeScale > 0 ? o.sizeScale : 1;
      this._track = null;
      this._others = [];
      this._chunks = null;
      this._doneCount = 0;
      this._headKey = '';
      this._dotKey = '';
      this._zoomOffset = 0;
      this._nameOffset = 0;
      this._lastFrame = null;
      this._loaded = false;
      this._interactFns = new Set();
      this._clr = { z: 12, ready: Promise.resolve() };
      this._terrainExag = this._settings.exaggeration;
      this.tileErrors = 0;
      this.map = null;

      const mapOpts = {
        container,
        style: buildStyle(this._settings),
        interactive: o.interactive !== false,
        attributionControl: o.attributionControl ? { compact: true } : false,
        fadeDuration: 0,
        maxPitch: 85,
        canvasContextAttributes: { antialias: true },
        maxCanvasSize: [8192, 8192],
        centerClampedToGround: true,
        center: [25.0, 46.0],
        zoom: 6,
      };
      if (o.pixelRatio > 0) mapOpts.pixelRatio = o.pixelRatio;
      if (o.lowMemory) mapOpts.maxTileCacheSize = 16; // off-screen tiles kept per source (default: ~5 screens full)

      const webglError = () => new T3.UserError('A térkép nem indult el. A böngészőben ki van kapcsolva a 3D grafika (WebGL)?');
      try {
        this.map = new maplibregl.Map(mapOpts);
      } catch (e) {
        this.ready = Promise.reject(webglError());
        return;
      }
      const map = this.map;

      this.ready = new Promise((resolve, reject) => {
        map.once('load', () => {
          this._loaded = true;
          this._installLayers();
          if (this._track) this._loadTrackData();
          if (this._lastFrame) this.applyFrame(this._lastFrame, { zoomOffset: this._zoomOffset });
          resolve();
        });
        map.once('webglcontextcreationerror', () => reject(webglError()));
      });

      // Without an 'error' listener MapLibre logs every failed tile to the console.
      let keyFails = 0;
      map.on('error', (e) => {
        if (e && (e.sourceId || e.tile || e.source)) {
          this.tileErrors++;
          const status = e.error && e.error.status;
          const src = e.sourceId || (e.source && e.source.id);
          // Esri key expired / quota used up: switch every map on the page to the free layer.
          if (T3.imagery.provider === 'esri' && src === 'sat' && KEY_FAIL_STATUS.includes(status) && ++keyFails >= 3) {
            T3.imagery.fallback();
          }
        } else console.warn('[T3.MapView]', e && e.error ? e.error : e);
      });
      this._offImagery = T3.bus.on('imagery', () => this._swapImagery());

      this._onInteract = (e) => {
        if (!e || !e.originalEvent) return; // programmatic camera moves (jumpTo) have no originalEvent
        for (const fn of this._interactFns) fn(e);
      };
      for (const ev of ['dragstart', 'rotatestart', 'pitchstart', 'zoomstart']) map.on(ev, this._onInteract);
    }

    // -- setup ----------------------------------------------------------------------------------------------------

    _imagePixelRatio() {
      return Math.max(2, this.map.getPixelRatio());
    }

    _installImages() {
      const map = this.map;
      const s = this._sizeScale;
      const pr = this._imagePixelRatio();
      const glyph = iconGlyph(this._settings.icon) || '🐎';
      const badge = drawBadge(glyph, s, pr);
      const put = (id, data) => {
        if (map.hasImage(id)) {
          const cur = map.getImage(id);
          if (cur && cur.data.width === data.width && cur.data.height === data.height && cur.pixelRatio === pr) {
            map.updateImage(id, data);
            return;
          }
          map.removeImage(id);
        }
        map.addImage(id, data, { pixelRatio: pr });
      };
      put('badge', badge.data);
      put('start', drawStart(s, pr));
      put('finish', drawFinish(s, pr));
      this._badgeLift = badge.liftPx;
      this._badgeGlyph = glyph;
    }

    /** (Re)creates the images and data layers; sources and their data are kept. */
    _installLayers() {
      const map = this.map;
      // Layers go first so images whose size changed can be replaced without being in use.
      for (const layer of dataLayers(this._settings, 1, 0)) if (map.getLayer(layer.id)) map.removeLayer(layer.id);
      this._installImages();
      for (const layer of dataLayers(this._settings, this._sizeScale, this._badgeLift)) map.addLayer(layer);
      this._syncNames(true);
      this._layersSettings = Object.assign({}, this._settings);
    }

    /** Adds or removes the place-name source and layers to match settings.labels (`rebuild`: new size scale). */
    _syncNames(rebuild) {
      const map = this.map;
      const on = !!this._settings.labels;
      const layers = nameLayers(this._sizeScale * Math.pow(2, this._zoomOffset)); // preview: same share of the picture as in the video
      this._nameOffset = this._zoomOffset;
      const has = !!map.getLayer(layers[0].id);
      if (has && (!on || rebuild)) for (const l of layers) map.removeLayer(l.id);
      if (on) {
        if (!map.getSource('names')) map.addSource('names', { type: 'vector', url: URL_NAMES });
        // Above the draped lines, below pins and dot (text between draped layers would cost an extra terrain pass).
        if (!has || rebuild) for (const l of layers) map.addLayer(l, 'markers');
      } else if (map.getSource('names')) map.removeSource('names');
    }

    // -- data -----------------------------------------------------------------------------------------------------

    /** Sets the route (and optional faint extra routes). Safe to call before `ready`. */
    setTrack(track, otherTracks) {
      this._track = track;
      this._others = otherTracks || [];
      this._chunks = buildChunks(track);
      this._prefetchClearanceDem(track);
      if (this._loaded) this._loadTrackData();
    }

    _loadTrackData() {
      const map = this.map;
      const t = this._track;
      map.removeFeatureState({ source: 'route' });
      this._doneCount = 0;
      this._headKey = '';
      this._dotKey = '';
      map.getSource('route').setData(this._chunks.fc);
      map.getSource('route-full').setData({ type: 'FeatureCollection', features: [multiLine(t)] });
      map.getSource('head').setData(EMPTY_FC);
      map.getSource('dot').setData(EMPTY_FC);
      map.getSource('others').setData({ type: 'FeatureCollection', features: this._others.filter((o) => o && o.n > 1).map(multiLine) });
      this.refreshStops();
      map.getSource('wpts').setData(pointFC((t.wpts || []).map((w) => ({ lon: w.lon, lat: w.lat, props: { name: String(w.name || '') } }))));
      const last = t.n - 1;
      map.getSource('markers').setData(pointFC([
        { lon: t.lon[0], lat: t.lat[0], props: { kind: 'start', order: 0 } },
        { lon: t.lon[last], lat: t.lat[last], props: { kind: 'finish', order: 1 } },
      ]));
    }

    /** Redraws the stop dots; stops the user switched off (`off`) are left out. */
    refreshStops() {
      if (!this._loaded || !this._track) return;
      this.map.getSource('stops').setData(pointFC((this._track.stops || []).filter((s) => !s.off).map((s) => ({ lon: s.lon, lat: s.lat }))));
    }

    /** Prefetches DEM tiles around the route (+3 km for camera positions) for the terrain-clearance check. */
    _prefetchClearanceDem(track) {
      const [[minLon, minLat], [maxLon, maxLat]] = track.bbox;
      const midLat = (minLat + maxLat) / 2;
      const dLat = (3000 / EARTH_R) * (180 / Math.PI);
      const dLon = dLat / Math.max(0.1, Math.cos((midLat * Math.PI) / 180));
      let z = 12;
      let tiles = tilesForBox(minLon - dLon, minLat - dLat, maxLon + dLon, maxLat + dLat, z);
      while (tiles.length > 36 && z > 7) tiles = tilesForBox(minLon - dLon, minLat - dLat, maxLon + dLon, maxLat + dLat, --z);
      const jobs = tiles.map(([x, y]) => () => demTile(z, x, y).promise);
      this._clr = { z, ready: runLimited(jobs, DEM_PARALLEL) };
    }

    // -- settings -------------------------------------------------------------------------------------------------

    /** Applies colour, icon, imagery, labels, exaggeration, showAhead and stop dots without reloading the style. */
    applySettings(settings) {
      this._settings = fullSettings(settings);
      if (!this._loaded) return;
      const s = this._settings;
      const map = this.map;
      const vis = (on) => (on ? 'visible' : 'none');
      map.setLayoutProperty('sat', 'visibility', vis(s.imagery !== 'topo'));
      map.setLayoutProperty('topo', 'visibility', vis(s.imagery === 'topo'));
      this._syncNames();
      if (s.exaggeration !== this._terrainExag) {
        this._terrainExag = s.exaggeration;
        map.setTerrain({ source: 'dem', exaggeration: s.exaggeration });
      }
      const L = this._layersSettings || {};
      const paintChanged = L.color !== s.color || L.icon !== s.icon || L.showAhead !== s.showAhead ||
        (L.show && L.show.stops) !== s.show.stops;
      if (!paintChanged) return;
      const glyph = iconGlyph(s.icon);
      if (glyph && glyph !== this._badgeGlyph) this._installImages();
      // Re-apply every data-layer paint/layout value: cheap, and keeps one source of truth (dataLayers()).
      for (const layer of dataLayers(s, this._sizeScale, this._badgeLift)) {
        for (const [k, v] of Object.entries(layer.paint || {})) map.setPaintProperty(layer.id, k, v);
        for (const [k, v] of Object.entries(layer.layout || {})) map.setLayoutProperty(layer.id, k, v);
      }
      this._layersSettings = Object.assign({}, s);
    }

    /** Changes the size multiplier of lines, dots and marker images (rebuilds data layers, keeps sources). */
    setSizeScale(scale) {
      if (!(scale > 0) || scale === this._sizeScale) return;
      this._sizeScale = scale;
      if (this._loaded) this._installLayers();
    }

    // -- per frame ------------------------------------------------------------------------------------------------

    /**
     * Shows one director frame: camera (+zoomOffset, with terrain clearance), trail reveal, dot, halo pulse and icon.
     */
    applyFrame(frame, opts) {
      if (!frame) return;
      this._lastFrame = frame;
      this._zoomOffset = (opts && opts.zoomOffset) || 0;
      if (!this._loaded) return;
      if (this._settings.labels && Math.abs(this._zoomOffset - this._nameOffset) > 0.02) this._syncNames(true); // preview resized
      this._applyCamera(frame.cam, this._zoomOffset);
      if (!this._track) return;
      this._applyTrail(frame);
      this._applyDot(frame);
    }

    /** Camera only, using the zoom offset of the last applyFrame. */
    setCameraFromFrame(frame) {
      if (frame && this._loaded) this._applyCamera(frame.cam, this._zoomOffset);
    }

    _applyCamera(cam, zoomOffset) {
      if (!cam || !cam.center) return;
      const lon = cam.center[0];
      const lat = cam.center[1];
      const zoom = cam.zoom + zoomOffset;
      if (![lon, lat, zoom, cam.pitch, cam.bearing].every(Number.isFinite)) return;
      const pitch = this._clearPitch(lon, lat, zoom, cam.pitch, cam.bearing);
      this.map.jumpTo({ center: [lon, lat], zoom, pitch, bearing: cam.bearing });
    }

    /** Rendered (exaggerated) terrain height at lon/lat, or NaN when unknown. */
    _terrainAt(lon, lat) {
      const v = demLookup(lon, lat, this._clr.z);
      if (Number.isFinite(v)) return v * this._terrainExag;
      const q = this.map.queryTerrainElevation([lon, lat]);
      return q == null ? NaN : q;
    }

    /**
     * Largest pitch ≤ `pitch` that keeps the camera ≥ 60 m above terrain at its own position and keeps the line of
     * sight to the centre clear (required clearance tapers to 0 towards the centre). Pure function of the camera and
     * the DEM cache, so preview and export agree.
     */
    _clearPitch(lon, lat, zoom, pitch, bearing) {
      if (!this.map.getTerrain() || pitch <= MIN_PITCH) return pitch;
      const ground = this._terrainAt(lon, lat);
      if (!Number.isFinite(ground)) return pitch;
      const h = this.map.getContainer().clientHeight;
      const fov = (this.map.getVerticalFieldOfView() * Math.PI) / 180;
      const camDistPx = h / 2 / Math.tan(fov / 2);
      const latR = (lat * Math.PI) / 180;
      const dist = (camDistPx * EARTH_CIRC * Math.cos(latR)) / (512 * 2 ** zoom); // camera ↔ centre, metres
      const back = ((bearing + 180) * Math.PI) / 180;
      const north = Math.cos(back);
      const east = Math.sin(back);
      const degPerM = 180 / (Math.PI * EARTH_R);
      const SAMPLES = [0, 0.15, 0.3, 0.45, 0.6, 0.75]; // fraction of the way from camera to centre
      const ok = (p) => {
        const pr = (p * Math.PI) / 180;
        const horiz = dist * Math.sin(pr);
        const up = dist * Math.cos(pr);
        for (const u of SAMPLES) {
          const d = horiz * (1 - u);
          const g = this._terrainAt(lon + (east * d * degPerM) / Math.cos(latR), lat + north * d * degPerM);
          if (Number.isFinite(g) && ground + up * (1 - u) - g < CLEARANCE_M * (1 - u)) return false;
        }
        return true;
      };
      if (ok(pitch)) return pitch;
      let lo = MIN_PITCH;
      let hi = pitch;
      if (!ok(lo)) return lo;
      for (let i = 0; i < 10; i++) {
        const mid = (lo + hi) / 2;
        if (ok(mid)) lo = mid;
        else hi = mid;
      }
      return lo;
    }

    /** Fractional point index the trail is revealed to (dot position during the body, else from frame.progress). */
    _revealPos(frame) {
      const t = this._track;
      const d = t.d;
      const last = t.n - 1;
      const progress = Number.isFinite(frame.progress) ? frame.progress : 0;
      const dot = frame.dot;
      if (dot && Number.isFinite(dot.i)) {
        const i = Math.max(0, Math.min(last, dot.i | 0));
        const f = i < last ? Math.max(0, Math.min(1, dot.f || 0)) : 0;
        const dd = i < last ? d[i] + f * (d[i + 1] - d[i]) : d[i];
        if (Math.abs(dd - progress) < 1) return i + f;
      }
      if (progress <= d[0]) return 0;
      if (progress >= d[last]) return last;
      let lo = 0;
      let hi = last; // largest i with d[i] <= progress
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (d[mid] <= progress) lo = mid;
        else hi = mid - 1;
      }
      const span = d[lo + 1] - d[lo];
      return lo + (span > 0 ? (progress - d[lo]) / span : 0);
    }

    _applyTrail(frame) {
      const map = this.map;
      const t = this._track;
      const ch = this._chunks;
      const pos = this._revealPos(frame);
      // First chunk not fully revealed: chunks before it are done.
      let lo = 0;
      let hi = ch.end.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ch.end[mid] <= pos) lo = mid + 1;
        else hi = mid;
      }
      const k = lo;
      if (k !== this._doneCount) {
        const done = k > this._doneCount;
        for (let c = Math.min(k, this._doneCount); c < Math.max(k, this._doneCount); c++) {
          map.setFeatureState({ source: 'route', id: c }, { done });
        }
        this._doneCount = k;
      }
      // Partial head: from the chunk start to the exact reveal position.
      let head = EMPTY_FC;
      let key = '';
      if (k < ch.end.length && ch.start[k] < pos) {
        const i = Math.floor(pos);
        const f = pos - i;
        const coords = lineCoords(t, ch.start[k], i);
        if (f > 0 && i + 1 <= ch.end[k]) coords.push([t.lon[i] + f * (t.lon[i + 1] - t.lon[i]), t.lat[i] + f * (t.lat[i + 1] - t.lat[i])]);
        if (coords.length > 1) {
          head = { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } };
          key = k + ':' + pos;
        }
      }
      if (key !== this._headKey) {
        this._headKey = key;
        map.getSource('head').setData(head);
      }
    }

    _applyDot(frame) {
      const dot = frame.dot;
      const p = Number.isFinite(frame.pulse) ? frame.pulse : 0;
      const ok = dot && Number.isFinite(dot.lon) && Number.isFinite(dot.lat);
      const key = ok ? dot.lon + ',' + dot.lat + ',' + p : '';
      if (key === this._dotKey) return;
      this._dotKey = key;
      this.map.getSource('dot').setData(ok
        ? { type: 'Feature', properties: { p }, geometry: { type: 'Point', coordinates: [dot.lon, dot.lat] } }
        : EMPTY_FC);
    }

    // -- camera helpers ---------------------------------------------------------------------------------------------

    /** Frames the whole route (pitched overview), e.g. after loading a file or for a still. */
    fitOverview(padding) {
      if (!this._track || !this.map) return;
      const c = this.map.getContainer();
      const pad = Math.max(0, Math.min(padding == null ? 40 : padding, c.clientWidth * 0.2, c.clientHeight * 0.2));
      this.map.fitBounds(this._track.bbox, { padding: pad, pitch: 45, bearing: this.map.getBearing(), duration: 0 });
    }

    // -- rendering / capture ----------------------------------------------------------------------------------------

    /**
     * Renders until every source (imagery, terrain, route data, glyphs) for the current camera is loaded.
     * Also waits for the clearance DEM prefetch. Resolves false on timeout (frame is then "degraded") and promptly
     * (false) when the optional AbortSignal fires. Between redraws it waits ≤ 16 ms (hidden tab: or until the next map
     * data event), so it keeps going in the background (see waitForProgress). Uses real time (performance.now), not MapLibre's frozen
     * export clock.
     */
    async settle(timeoutMs, signal) {
      const limit = timeoutMs == null ? 20000 : timeoutMs;
      const t0 = performance.now();
      const map = this.map;
      if (!map) return false;
      await waitFor(this._clr.ready, limit, signal);
      for (;;) {
        if (signal && signal.aborted) return false;
        map.redraw();
        if (map.loaded() && map.areTilesLoaded()) return true;
        const left = limit - (performance.now() - t0);
        if (left < 0) return false;
        await waitForProgress(map, Math.min(16, left + 1), signal);
      }
    }

    /** Draws the current map into a 2D context. Must stay synchronous: the WebGL buffer is cleared after this task. */
    capture(ctx, w, h) {
      if (!this.map) return;
      this.map.redraw();
      ctx.drawImage(this.map.getCanvas(), 0, 0, w, h);
    }

    /** Screen position (CSS px of this map) of a lon/lat. */
    project(lon, lat) {
      if (!this.map) return { x: NaN, y: NaN };
      const p = this.map.project([lon, lat]);
      return { x: p.x, y: p.y };
    }

    /** Calls fn when the user starts moving the map by hand. Returns an unsubscribe function. */
    onUserInteract(fn) {
      this._interactFns.add(fn);
      return () => this._interactFns.delete(fn);
    }

    resize() {
      if (this.map) this.map.resize();
    }

    /** Replaces the satellite source after T3.imagery changed provider (keeps layer order). */
    _swapImagery() {
      const map = this.map;
      if (!map || !this._loaded) return;
      const layers = map.getStyle().layers;
      const at = layers.findIndex((l) => l.id === 'sat');
      const before = at >= 0 && layers[at + 1] ? layers[at + 1].id : undefined;
      if (map.getLayer('sat')) map.removeLayer('sat');
      if (map.getSource('sat')) map.removeSource('sat');
      map.addSource('sat', satSource());
      map.addLayer({ id: 'sat', type: 'raster', source: 'sat', layout: { visibility: this._settings.imagery !== 'topo' ? 'visible' : 'none' }, paint: { 'raster-fade-duration': 0 } }, before);
      map.triggerRepaint();
    }

    destroy() {
      if (this._offImagery) this._offImagery();
      this._offImagery = null;
      this._interactFns.clear();
      if (this.map) this.map.remove();
      this.map = null;
      this._loaded = false;
      this._track = null;
      this._chunks = null;
      this._lastFrame = null;
    }
  };
})();
