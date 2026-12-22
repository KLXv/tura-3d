/* Túra 3D v2 — js/director.js
 * The "director": a pure, deterministic timeline for one video.
 * Given a Track, Settings and the output size it precomputes every camera sample once
 * (fixed dt = 1/fps), so frameAt(vt) is a cheap interpolation that is identical in the
 * preview and in the export. No DOM, no map, no wall clock, no randomness.
 *
 * Contract notes:
 * - settings are merged over T3.DEFAULT_SETTINGS; a missing show flag counts as "on".
 *   duration is clamped to [10, 600] s (intro + outro need ~7 s), fps to [1, 120].
 * - Zoom clamps (12.3 … 16.2) apply at the 1080-px reference; for another output size the
 *   whole camera zoom is shifted by log2(min(w,h)/1080), so a Director built for a small
 *   preview frame shows exactly the same ground as one built for the export size.
 * - The dot sits ~58 % down the frame: the forward shift is solved with MapLibre's real
 *   perspective (vertical fov 36.87°) instead of the flat 0.08·h·m/px approximation,
 *   which would put it at ~55 % at pitch 58.
 * - Inside a stop the *drawn* dot eases onto the stop centroid (no GPS wander while time
 *   races); dot.i/f and progress still follow the real track.
 * - Stops get min(1.2 s, uncompressed share) of video each, all stops together at most
 *   30 % of the body. With compressStops off they keep real-time weight (no gap cap),
 *   except a ≥ 6 h segment break (overnight), which always gets only the 30 s gap cap.
 * - HUD elapsed uses track.tc (t without ≥ 6 h breaks, like stats.total) when present.
 * - Highlights: at most min(4, floor(body/8 s)); spacing ≥ max(15 % of body, 6 s) so the
 *   orbit bumps never overlap; none within 3.5 s of the body ends. A waypoint within
 *   150 m of the peak names the peak. The place pill is shown for 'peak' and 'wpt' only
 *   (a stop already has its badge).
 * - hud.profile.alpha is 0 when the track has no elevation (a flat strip says nothing).
 * - hud.summary also carries `title` and `sub` (date line) for the card header.
 * - this.overview = { center, zoom, pitch, bearing } is exposed (extra) for UI/map use.
 * - opts.preview is accepted but changes nothing: preview and export must match.
 * - Mercator helpers are local (forward + inverse must share one convention).
 */
(function () {
  'use strict';

  const T3 = (window.T3 = window.T3 || {});

  const RAD = Math.PI / 180;
  const WORLD_M = 40075016.686;                         // equatorial circumference, m
  const TILE = 512;                                     // MapLibre world tile size, px
  const REF_PX = 1080;                                  // layout reference (short side)
  const TAN_HALF_FOV = Math.tan(0.6435011087932844 / 2); // MapLibre 5 default vertical fov

  // Timeline (seconds of video unless noted).
  const TL = {
    fadeIn: 0.3, fadeOut: 0.4,
    introHold: 0.55,            // overview hold until 0.55·I, then fly to the first body cam
    titleIn: 0.2, titleFade: 0.4, titleOut: 0.5,   // title card: in from 0.2 s, out by 0.5·I
    outroHold: 0.6, outroPull: 2.2,
    summaryAt: 1.0, summaryFade: 0.5,
    liveOutFrom: 0.6, liveOutTo: 1.0,              // live panel yields to the summary card
    driftIn: -6, driftOut: -4,                     // overview bearing drift, °/s
    ovPitch: 45, ovFill: 0.75, ovPitchZoom: 0.35, ovZoomMin: 2, ovZoomMax: 15.5,
    ovTilt: -20,                                   // overview bearing = main direction − 20°
  };

  // Body pacing and follow camera.
  const BODY = {
    ramp: 1.2,                  // smoothstep speed ramp at both body ends
    gapCap: 30,                 // raw seconds a non-stop time gap may take (compressStops)
    longBreak: 6 * 3600,        // s: a segment break this long is compressed time, always capped
    stopVideo: 1.2, stopBudget: 0.3, stopOff: 0.15,
    pxPerSec: 200, zoomMin: 12.3, zoomMax: 16.2,
    speedWindow: 5, zoomTau: 3, bearTau: 2, maxTurn: 25,
    behind: 40, lookSec: 4, lookMin: 150, lookMax: 1500,
    dotFrac: 0.08,              // dot 8 % of the height below centre → ~58 % down
    centerSigma: 0.2,           // zero-lag Gaussian smoothing of the followed point, s
  };

  const STYLE = {
    film: { pitch: 58, zoomOff: 0 },
    bird: { pitch: 35, zoomOff: -1.2, drift: 4, driftSpan: 25 },
    orbit: { pitch: 55, zoomOff: 0, rate: 8 },
  };

  const HL = {
    slow: 0.3,                  // local speed factor at a highlight
    dipVideo: 3.6,              // video length of the whole slow-down (plateau ≈ 2 s)
    orbitDeg: 50, orbitDur: 5.5,
    maxCount: 4, secPerHighlight: 8,
    spacingFrac: 0.15, spacingMin: 6, edge: 3.5,
    wptRadius: 150,
    placeBefore: 1.0, placeAfter: 1.8,
  };

  const POP = { in: 0.25, out: 0.3, badgeLead: 0.1, badgeMin: 1.8, badgeKeepMin: 0.8 };

  /* ---------- small pure helpers ---------- */

  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const normDeg = (a) => { a = ((a + 180) % 360 + 360) % 360 - 180; return a; };   // [-180,180)

  const mercX = (lon) => (lon + 180) / 360;
  const mercY = (lat) => {
    const s = Math.sin(clamp(lat, -85.0511, 85.0511) * RAD);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  };
  const lonOf = (x) => x * 360 - 180;
  const latOf = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / RAD;

  // Largest i in [0, n-2] with arr[i] <= x (arr non-decreasing).
  function segIndex(arr, n, x) {
    let lo = 0, hi = n - 1;
    if (x <= arr[0]) return 0;
    if (x >= arr[n - 1]) return n - 2;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (arr[m] <= x) lo = m; else hi = m;
    }
    return lo;
  }

  // Largest k with starts[k] <= x, or -1.
  function lastStartBefore(starts, x) {
    let lo = 0, hi = starts.length - 1, r = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (starts[m] <= x) { r = m; lo = m + 1; } else hi = m - 1;
    }
    return r;
  }

  // ∫0^x smoothstep = x³ − x⁴/2 (x in [0,1]).
  const rampInt = (x) => x * x * x - 0.5 * x * x * x * x;

  // Highlight slow-down profile over x in [-1,1]: plateau |x|<0.4, smoothstep edges.
  // dipTable()[k] = ∫_{-1}^{x_k} (1/g − 1) dx with g = 1 − (1−slow)·shape(x).
  let DIP = null;
  function dipTable() {
    if (DIP) return DIP;
    const E = T3.ease, N = 2048, tab = new Float64Array(N + 1);
    const extra = (x) => {
      const p = E.smoothstep(-1, -0.4, x) * (1 - E.smoothstep(0.4, 1, x));
      return 1 / (1 - (1 - HL.slow) * p) - 1;
    };
    let prev = extra(-1), acc = 0;
    for (let k = 1; k <= N; k++) {
      const cur = extra(-1 + (2 * k) / N);
      acc += 0.5 * (prev + cur) * (2 / N);
      tab[k] = acc;
      prev = cur;
    }
    DIP = { tab, N, total: acc };
    return DIP;
  }
  function dipCum(x) {
    const D = dipTable();
    if (x <= -1) return 0;
    if (x >= 1) return D.total;
    const p = ((x + 1) / 2) * D.N, k = Math.floor(p), f = p - k;
    return D.tab[k] + (D.tab[Math.min(D.N, k + 1)] - D.tab[k]) * f;
  }

  // Screen-space-aware centre blend between two cameras (zoom z0 → z1, ease e).
  // Zooming in: the target's screen offset shrinks linearly in e; zooming out: the
  // origin's offset grows linearly in e. Avoids the "swing away, rush back" of a plain lerp.
  function centerWeight(z0, z1, e) {
    if (Math.abs(z1 - z0) < 1e-3) return e;
    const z = z0 + (z1 - z0) * e;
    return z1 > z0 ? 1 - (1 - e) * Math.pow(2, z0 - z) : e * Math.pow(2, z1 - z);
  }

  // Ground metres per output pixel needed to put a point `frac`·h below the frame centre
  // at the given pitch, expressed in "pixels at the centre" (multiply by m/px).
  function forwardShiftPx(h, pitchDeg, frac) {
    const p = pitchDeg * RAD;
    const delta = Math.atan(2 * frac * TAN_HALF_FOV);       // ray angle below view axis
    const camDist = (0.5 * h) / TAN_HALF_FOV;               // MapLibre cameraToCenterDistance
    return camDist * (Math.sin(p) - Math.cos(p) * Math.tan(p - delta));
  }

  /* ---------- Director ---------- */

  class Director {
    constructor(track, settings, out, opts) {
      const defaults = T3.DEFAULT_SETTINGS || {};
      const s = Object.assign({}, defaults, settings || {});
      s.show = Object.assign({}, defaults.show || {}, (settings && settings.show) || {});
      this.settings = s;
      this.opts = opts || {};
      this.track = track;
      this.out = { w: Math.max(1, +out.w || REF_PX), h: Math.max(1, +out.h || REF_PX) };

      if (!track || !(track.n >= 2)) throw new Error('Director: a track needs at least 2 points');

      this.duration = clamp(+s.duration || 40, 10, 600);
      this.fps = Math.round(clamp(+s.fps || 30, 1, 120));
      this.style = STYLE[s.camera] ? s.camera : 'film';
      this.camZoom = clamp(Number.isFinite(+s.camZoom) ? +s.camZoom : 0, -2, 1.5); // user distance: + closer
      this.timed = !!(track.timed && track.t);
      this.n = track.n;
      this.dTot = track.d[track.n - 1];
      this.zoomScale = Math.log2(Math.min(this.out.w, this.out.h) / REF_PX);

      const D = this.duration;
      const I = clamp(0.1 * D, 3, 5);
      const O = clamp(0.14 * D, 4, 7);
      this.B = D - I - O;
      this.R = Math.min(BODY.ramp, this.B / 4);
      this.W = this.B - this.R;                 // body length in "full-speed" seconds
      this.phases = { introEnd: I, bodyStart: I, bodyEnd: D - O, outroStart: D - O };

      this._prepStops();
      this._mainDir = this._mainDirection();
      this.overview = this._overviewCam();
      this._pickHighlights();
      this._buildBody();
      this._buildPopups();
      this._buildStrings();
    }

    /* ----- stops ----- */

    _prepStops() {
      const tr = this.track, n = this.n;
      this.stopOf = new Int32Array(n).fill(-1);        // stop index for step i → i+1
      this.stops = [];
      if (!this.timed || !Array.isArray(tr.stops)) return;
      const hidden = !!(this.settings.show && this.settings.show.stops === false);
      for (const st of tr.stops) {
        const a = clamp(Math.floor(st.a), 0, n - 1), b = clamp(Math.floor(st.b), 0, n - 1);
        if (b <= a) continue;
        const j = this.stops.length;
        let lat = st.lat, lon = st.lon;
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) { lat = tr.lat[a]; lon = tr.lon[a]; }
        this.stops.push({ a, b, dur: st.dur, name: (st.name && String(st.name).trim()) || null, lat, lon, raw: tr.t[b] - tr.t[a], off: hidden || !!st.off });
        for (let k = a; k < b; k++) this.stopOf[k] = j;
      }
    }

    /* ----- pacing: route ↔ body video time ----- */

    // Per-point cumulative virtual time V (units: body seconds at full speed, before
    // ramps and highlight dips) for a given number of highlight dips.
    _buildV(nH) {
      const tr = this.track, n = this.n, t = tr.t, d = tr.d;
      const compress = this.settings.compressStops !== false;
      const mw = new Float64Array(n);                 // raw moving weight of step k
      let Mtot = 0;
      for (let k = 0; k < n - 1; k++) {
        let w;
        if (this.timed) {
          const dt = Math.max(0, t[k + 1] - t[k]);
          if (!compress) w = tr.seg && tr.seg[k + 1] && dt >= BODY.longBreak ? BODY.gapCap : dt;
          else w = this.stopOf[k] >= 0 ? 0 : Math.min(dt, BODY.gapCap);
        } else {
          w = Math.max(0, d[k + 1] - d[k]);
          if (tr.seg && tr.seg[k + 1]) {
            // No distance across a segment break: give the hop a little time so the dot glides.
            const hop = T3.geo.dist(tr.lat[k], tr.lon[k], tr.lat[k + 1], tr.lon[k + 1]);
            w += Math.min(hop, 0.02 * this.dTot);
          }
        }
        mw[k] = w;
        Mtot += w;
      }
      const useStops = compress && this.stops.length > 0;
      if (Mtot <= 1e-9) {                              // nothing moves: pace by point index
        for (let k = 0; k < n - 1; k++) mw[k] = this.stopOf[k] >= 0 && useStops ? 0 : 1;
        Mtot = 0;
        for (let k = 0; k < n - 1; k++) Mtot += mw[k];
        if (Mtot === 0) { mw.fill(1); mw[n - 1] = 0; Mtot = n - 1; }
      }

      // Stop video budget.
      const sv = new Float64Array(this.stops.length);
      let sumS = 0;
      if (useStops) {
        const totalRaw = Math.max(1e-9, t[n - 1] - t[0]);
        for (let j = 0; j < this.stops.length; j++) {
          // A switched-off stop is still skipped over in time, but the dot passes without pausing.
          sv[j] = Math.min(this.stops[j].off ? BODY.stopOff : BODY.stopVideo, (this.B * this.stops[j].raw) / totalRaw);
          sumS += sv[j];
        }
        const cap = BODY.stopBudget * this.W;
        if (sumS > cap) { const f = cap / sumS; for (let j = 0; j < sv.length; j++) sv[j] *= f; sumS = cap; }
      }

      const dip = dipTable();
      const halfW = HL.dipVideo / (2 + dip.total);    // dip half-width in V units
      const dipCost = halfW * dip.total;              // extra video time per dip
      const Bmove = this.W - sumS - nH * dipCost;
      const scale = Math.max(Bmove, 1e-6) / Mtot;

      const V = new Float64Array(n);
      for (let k = 0; k < n - 1; k++) {
        const j = useStops ? this.stopOf[k] : -1;
        let w;
        if (j >= 0) {
          const st = this.stops[j];
          w = st.raw > 0 ? sv[j] * Math.max(0, t[k + 1] - t[k]) / st.raw : sv[j] / (st.b - st.a);
        } else w = mw[k] * scale;
        V[k + 1] = V[k] + w;
      }
      return { V, Vtot: V[n - 1], halfW, dipCost, Bmove, sumS };
    }

    // V → body video time u, and its inverse, for the current pacing (this.P).
    _U0(V) {
      const P = this.P;
      let u = V;
      for (let j = 0; j < P.dips.length; j++) u += P.halfW * dipCum((V - P.dips[j]) / P.halfW);
      return u;
    }
    _uToW(u) {
      const B = this.B, R = this.R;
      if (u <= 0) return 0;
      if (u >= B) return this.W;
      if (u > B - R) return this.W - R * rampInt((B - u) / R);
      if (u < R) return R * rampInt(u / R);
      return R / 2 + (u - R);
    }
    _wToU(w) {
      let lo = 0, hi = this.B;
      if (w <= 0) return 0;
      if (w >= this.W) return this.B;
      for (let it = 0; it < 56; it++) {
        const m = 0.5 * (lo + hi);
        if (this._uToW(m) < w) lo = m; else hi = m;
      }
      return 0.5 * (lo + hi);
    }
    _VofU(u) {
      const P = this.P;
      const target = this._uToW(u) * (P.U0tot / this.W);
      let lo = 0, hi = P.Vtot;
      if (target <= 0) return 0;
      if (target >= P.U0tot) return P.Vtot;
      for (let it = 0; it < 56; it++) {
        const m = 0.5 * (lo + hi);
        if (this._U0(m) < target) lo = m; else hi = m;
      }
      return 0.5 * (lo + hi);
    }
    _vtOfV(V) {
      const P = this.P;
      const w = this._U0(clamp(V, 0, P.Vtot)) * (this.W / P.U0tot);
      return this.phases.bodyStart + this._wToU(w);
    }
    _setPacing(nH, centersFn) {
      const b = this._buildV(nH);
      const P = { V: b.V, Vtot: b.Vtot, halfW: b.halfW, dips: [], U0tot: 0 };
      this.P = P;
      P.dips = centersFn ? centersFn(P.V) : [];
      P.U0tot = this._U0(P.Vtot);
      if (!(P.U0tot > 0)) P.U0tot = this.W;
      return b;
    }

    /* ----- highlights ----- */

    _pickHighlights() {
      const tr = this.track, n = this.n, geo = T3.geo, s = this.settings;
      const B = this.B;
      const maxCount = s.highlights === false ? 0 : Math.min(HL.maxCount, Math.floor(B / HL.secPerHighlight));
      this.highlights = [];
      if (maxCount < 1) { this._setPacing(0, null); return; }

      // Candidates in priority order: peak, waypoints near the route, longest stop.
      const cands = [];
      const lat0 = tr.lat[0], kx = 111320 * Math.cos(lat0 * RAD), ky = 110540;
      const nearest = (lat, lon) => {
        let best = -1, bd = Infinity;
        for (let i = 0; i < n; i++) {
          const dx = (tr.lon[i] - lon) * kx, dy = (tr.lat[i] - lat) * ky, q = dx * dx + dy * dy;
          if (q < bd) { bd = q; best = i; }
        }
        return { i: best, dist: geo.dist(lat, lon, tr.lat[best], tr.lon[best]) };
      };
      const wpts = Array.isArray(tr.wpts) ? tr.wpts : [];
      const wptHits = [];
      for (const w of wpts) {
        if (!Number.isFinite(w.lat) || !Number.isFinite(w.lon)) continue;
        const nb = nearest(w.lat, w.lon);
        if (nb.dist <= HL.wptRadius) wptHits.push({ i: nb.i, name: String(w.name || '').trim(), dist: nb.dist, lat: w.lat, lon: w.lon });
      }
      wptHits.sort((a, b) => a.i - b.i || a.dist - b.dist);

      const st = tr.stats || {};
      if (tr.ele && Number.isInteger(st.maxEleIdx) && st.maxEleIdx >= 0 && st.maxEleIdx < n) {
        const pi = st.maxEleIdx;
        let name = 'Legmagasabb pont';
        for (let k = 0; k < wptHits.length; k++) {
          const w = wptHits[k];
          if (w.name && geo.dist(w.lat, w.lon, tr.lat[pi], tr.lon[pi]) <= HL.wptRadius) {
            name = w.name; wptHits.splice(k, 1); break;
          }
        }
        const ele = Number.isFinite(st.maxEle) ? st.maxEle : tr.ele[pi];
        cands.push({ kind: 'peak', i: pi, name, ele });
      }
      for (const w of wptHits) {
        if (!w.name) continue;
        cands.push({ kind: 'wpt', i: w.i, name: w.name, ele: tr.ele ? tr.ele[w.i] : null });
      }
      if (this.stops.length) {
        let lj = -1;
        for (let j = 0; j < this.stops.length; j++) if (!this.stops[j].off && (lj < 0 || this.stops[j].dur > this.stops[lj].dur)) lj = j;
        const L = this.stops[lj], mid = L ? (L.a + L.b) >> 1 : 0;
        if (L) cands.push({ kind: 'stop', stop: lj, i: mid, name: L.name || 'Leghosszabb megálló', ele: tr.ele ? tr.ele[mid] : null });
      }

      const spacing = Math.max(HL.spacingFrac * B, HL.spacingMin);
      const centerV = (c, V) => (c.kind === 'stop' ? 0.5 * (V[this.stops[c.stop].a] + V[this.stops[c.stop].b]) : V[c.i]);

      // First guess with the full dip budget, then rebuild with the real count and drop
      // the lowest-priority pick until spacing and edge margins hold on the final timeline.
      let chosen = [];
      this._setPacing(maxCount, null);
      for (const c of cands) {
        if (chosen.length >= maxCount) break;
        const u = this._vtOfV(centerV(c, this.P.V)) - this.phases.bodyStart;
        if (u < HL.edge || u > B - HL.edge) continue;
        if (chosen.some((o) => Math.abs(o.u - u) < spacing)) continue;
        chosen.push(Object.assign({ u }, c));
      }
      for (;;) {
        // Pacing, pop-ins and lookups expect chronological order; `chosen` stays in priority
        // order so the lowest-priority pick is the one dropped below.
        const list = chosen.slice().sort((x, y) => x.u - y.u);
        const b = this._setPacing(list.length, (V) => list.map((c) => centerV(c, V)));
        let ok = b.Bmove > 0.25 * this.W;
        const us = list.map((c) => this._vtOfV(centerV(c, this.P.V)) - this.phases.bodyStart);
        for (let a = 0; ok && a < us.length; a++) {
          if (us[a] < HL.edge - 1e-6 || us[a] > B - HL.edge + 1e-6) ok = false;
          for (let k = 0; ok && k < a; k++) if (Math.abs(us[a] - us[k]) < spacing - 1e-6) ok = false;
        }
        if (ok || !list.length) {
          this.highlights = list.map((c, k) => ({ vt: this.phases.bodyStart + us[k], kind: c.kind, name: c.name, ele: Number.isFinite(c.ele) ? c.ele : null }));
          this._hlU = us;
          this._orbitDur = Math.min(HL.orbitDur, spacing);
          break;
        }
        chosen = chosen.slice(0, -1);
      }
    }

    /* ----- route sampling ----- */

    _interp(arr, i, f) { return f > 0 ? arr[i] + (arr[i + 1] - arr[i]) * f : arr[i]; }

    // Point on the route at virtual time V: indices + drawn (stop-snapped) position.
    _atV(V) {
      const tr = this.track, n = this.n, Va = this.P.V;
      let i = segIndex(Va, n, V);
      const span = Va[i + 1] - Va[i];
      let f = span > 0 ? clamp((V - Va[i]) / span, 0, 1) : 1;
      if (f >= 1) { i += 1; f = 0; }
      let lon = this._interp(tr.lon, i, f), lat = this._interp(tr.lat, i, f);
      const j = i < n - 1 ? this.stopOf[i] : -1;
      let g = 0;
      if (j >= 0) {
        const st = this.stops[j], v0 = Va[st.a], v1 = Va[st.b];
        if (v1 > v0) {
          const E = T3.ease, q = (V - v0) / (v1 - v0);
          g = E.smoothstep(0, 0.2, q) * (1 - E.smoothstep(0.8, 1, q));
          lon += (st.lon - lon) * g;
          lat += (st.lat - lat) * g;
        }
      }
      return { i, f, lon, lat, stop: j, g };
    }

    // Route position at cumulative distance x (last point at that distance on plateaus).
    _atDist(x) {
      const tr = this.track, n = this.n;
      x = clamp(x, 0, this.dTot);
      const i = segIndex(tr.d, n, x);
      const span = tr.d[i + 1] - tr.d[i];
      const f = span > 0 ? clamp((x - tr.d[i]) / span, 0, 1) : 1;
      return { lat: this._interp(tr.lat, i, f), lon: this._interp(tr.lon, i, f) };
    }

    // Route position at ungated geometric distance x (see _buildBody).
    _atGeo(x) {
      const tr = this.track, dg = this._dg, n = this.n;
      x = clamp(x, 0, dg[n - 1]);
      const i = segIndex(dg, n, x);
      const span = dg[i + 1] - dg[i];
      const f = span > 0 ? clamp((x - dg[i]) / span, 0, 1) : 1;
      return { lat: this._interp(tr.lat, i, f), lon: this._interp(tr.lon, i, f) };
    }

    // Route direction: start→end, or the principal axis for loops (oriented away from start).
    _mainDirection() {
      const tr = this.track, n = this.n, geo = T3.geo;
      const b = tr.bbox;
      const diag = b ? geo.dist(b[0][1], b[0][0], b[1][1], b[1][0]) : 0;
      const se = geo.dist(tr.lat[0], tr.lon[0], tr.lat[n - 1], tr.lon[n - 1]);
      if (se > 1 && se >= 0.3 * diag) return geo.bearing(tr.lat[0], tr.lon[0], tr.lat[n - 1], tr.lon[n - 1]);
      const step = Math.max(1, Math.ceil(n / 5000));
      const lat0 = tr.lat[0], lon0 = tr.lon[0], cx = Math.cos(lat0 * RAD);
      let mx = 0, my = 0, m = 0;
      for (let i = 0; i < n; i += step) { mx += (tr.lon[i] - lon0) * cx; my += tr.lat[i] - lat0; m++; }
      mx /= m; my /= m;
      let sxx = 0, syy = 0, sxy = 0, far = 0, fx = 0, fy = 0;
      for (let i = 0; i < n; i += step) {
        const x = (tr.lon[i] - lon0) * cx, y = tr.lat[i] - lat0;
        sxx += (x - mx) * (x - mx); syy += (y - my) * (y - my); sxy += (x - mx) * (y - my);
        const q = x * x + y * y;
        if (q > far) { far = q; fx = x; fy = y; }
      }
      if (sxx + syy <= 0) return 0;
      const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);  // angle from east, counter-clockwise
      let ex = Math.cos(th), ey = Math.sin(th);
      if (ex * fx + ey * fy < 0) { ex = -ex; ey = -ey; }
      return normDeg(90 - Math.atan2(ey, ex) / RAD);
    }

    // Whole-route framing for the output aspect, in mercator.
    _overviewCam() {
      const tr = this.track, n = this.n;
      const bearing = normDeg(this._mainDir + TL.ovTilt);
      const c = Math.cos(bearing * RAD), s = Math.sin(bearing * RAD);
      let rMin = Infinity, rMax = -Infinity, uMin = Infinity, uMax = -Infinity;
      for (let i = 0; i < n; i++) {
        const X = mercX(tr.lon[i]), Y = -mercY(tr.lat[i]);   // east / north, world units
        const r = X * c - Y * s, u = X * s + Y * c;            // screen right / up
        if (r < rMin) rMin = r; if (r > rMax) rMax = r;
        if (u < uMin) uMin = u; if (u > uMax) uMax = u;
      }
      const ex = (rMax - rMin) * TILE, ey = (uMax - uMin) * TILE;
      const zx = ex > 0 ? Math.log2((TL.ovFill * this.out.w) / ex) : Infinity;
      const zy = ey > 0 ? Math.log2((TL.ovFill * this.out.h) / ey) : Infinity;
      const zoom = clamp(Math.min(zx, zy) - TL.ovPitchZoom, TL.ovZoomMin + this.zoomScale, TL.ovZoomMax + this.zoomScale);
      const rc = 0.5 * (rMin + rMax), uc = 0.5 * (uMin + uMax);
      const X = rc * c + uc * s, Y = -rc * s + uc * c;
      return { center: [lonOf(X), latOf(-Y)], zoom, pitch: TL.ovPitch, bearing };
    }

    /* ----- body camera precomputation ----- */

    _buildBody() {
      const tr = this.track, geo = T3.geo, fps = this.fps, dt = 1 / fps, B = this.B;
      const K = Math.max(2, Math.ceil(B * fps - 1e-9) + 1);
      const u = new Float64Array(K);
      for (let k = 0; k < K; k++) u[k] = Math.min(k * dt, B);
      u[K - 1] = B;

      const V = new Float64Array(K), prog = new Float64Array(K), stopK = new Int32Array(K);
      // Ungated geometric distance: tr.d moves in ≥3 m jumps (stats gate), which made the dot surge/stall.
      const dg = (this._dg = new Float64Array(this.n)), RADM = Math.PI / 180;
      for (let i = 1; i < this.n; i++) {
        if (tr.seg[i]) { dg[i] = dg[i - 1]; continue; }
        const ky = 111320, kx = ky * Math.cos(tr.lat[i] * RADM);
        dg[i] = dg[i - 1] + Math.hypot((tr.lon[i] - tr.lon[i - 1]) * kx, (tr.lat[i] - tr.lat[i - 1]) * ky);
      }
      const progG = new Float64Array(K);
      const ax = new Float64Array(K), ay = new Float64Array(K), dlat = new Float64Array(K);
      for (let k = 0; k < K; k++) {
        V[k] = k === 0 ? 0 : k === K - 1 ? this.P.Vtot : this._VofU(u[k]);
        const p = this._atV(V[k]);
        prog[k] = this._interp(tr.d, p.i, p.f);
        progG[k] = this._interp(dg, p.i, p.f);
        stopK[k] = p.stop;
        ax[k] = mercX(p.lon); ay[k] = mercY(p.lat); dlat[k] = p.lat;
      }

      // Route speed in m per video second, averaged over a centred 5 s window of moving frames.
      const sp = new Float64Array(K);
      for (let k = 0; k < K; k++) {
        const a = Math.max(0, k - 1), b = Math.min(K - 1, k + 1);
        sp[k] = u[b] > u[a] ? (prog[b] - prog[a]) / (u[b] - u[a]) : 0;
      }
      const cs = new Float64Array(K + 1), cn = new Float64Array(K + 1);
      for (let k = 0; k < K; k++) {
        const mv = stopK[k] < 0 ? 1 : 0;
        cs[k + 1] = cs[k] + sp[k] * mv; cn[k + 1] = cn[k] + mv;
      }
      const vFallback = cn[K] > 0 ? cs[K] / cn[K] : this.dTot / B;
      const hw = Math.max(1, Math.round((BODY.speedWindow / 2) * fps));
      const vel = new Float64Array(K);
      for (let k = 0; k < K; k++) {
        const a = Math.max(0, k - hw), b = Math.min(K, k + hw + 1);
        const cnt = cn[b] - cn[a];
        vel[k] = cnt > 0 ? (cs[b] - cs[a]) / cnt : vFallback;
      }

      // Followed point: zero-lag Gaussian over frames (kills GPS zig-zag, softens stop snaps).
      const sig = BODY.centerSigma * fps, rad = Math.ceil(3 * sig);
      const kern = new Float64Array(rad + 1);
      for (let q = 0; q <= rad; q++) kern[q] = Math.exp((-q * q) / (2 * sig * sig));
      const sx = new Float64Array(K), sy = new Float64Array(K);
      for (let k = 0; k < K; k++) {
        let wx = 0, wy = 0, ws = 0;
        for (let q = -rad; q <= rad; q++) {
          const m = k + q;
          if (m < 0 || m >= K) continue;
          const w = kern[q < 0 ? -q : q];
          wx += ax[m] * w; wy += ay[m] * w; ws += w;
        }
        sx[k] = wx / ws; sy[k] = wy / ws;
      }
      // Dot progress: same zero-lag Gaussian over the along-route distance. Per-fix speed noise made the
      // dot surge and brake every frame against the smooth camera (a visible shiver); a scalar distance
      // smoothed this way keeps the dot exactly on the line.
      const smooth1 = (src) => {
        const out = new Float64Array(K);
        for (let k = 0; k < K; k++) {
          let wp = 0, ws = 0;
          for (let q = -rad; q <= rad; q++) {
            const m = k + q;
            if (m < 0 || m >= K) continue;
            const w = kern[q < 0 ? -q : q];
            wp += src[m] * w; ws += w;
          }
          out[k] = k === 0 || k === K - 1 ? src[k] : wp / ws;
        }
        return out;
      };
      const progS = smooth1(prog), progGS = smooth1(progG);

      const style = STYLE[this.style];
      const zoomRef = (lat, v) => {
        if (!(v > 1e-6)) return BODY.zoomMax;
        const z = Math.log2((WORLD_M * Math.cos(lat * RAD) * BODY.pxPerSec) / (TILE * v));
        return clamp(z, BODY.zoomMin, BODY.zoomMax);
      };
      const filmTarget = (k, prev) => {
        const look = clamp(vel[k] * BODY.lookSec, BODY.lookMin, BODY.lookMax);
        let d0 = prog[k], d1 = prog[k];
        const j = stopK[k];
        if (j >= 0) { d0 = tr.d[this.stops[j].a]; d1 = tr.d[this.stops[j].b]; }
        const p0 = this._atDist(d0 - BODY.behind), p1 = this._atDist(d1 + look);
        if (geo.dist(p0.lat, p0.lon, p1.lat, p1.lon) < 5) return prev;
        return geo.bearing(p0.lat, p0.lon, p1.lat, p1.lon);
      };

      const cLon = new Float64Array(K), cLat = new Float64Array(K), zoom = new Float64Array(K);
      const bear = new Float64Array(K);
      const shiftPx = this.style === 'orbit' ? 0 : forwardShiftPx(this.out.h, style.pitch, BODY.dotFrac);
      const b0 = filmTarget(0, this._mainDir);
      let z = zoomRef(dlat[0], vel[0]), b = b0;
      for (let k = 0; k < K; k++) {
        const h = k > 0 ? u[k] - u[k - 1] : 0;
        // Zoom: EMA τ = 3 s on the speed-derived target.
        z += (zoomRef(dlat[k], vel[k]) - z) * (1 - Math.exp(-h / BODY.zoomTau));
        // Bearing per style.
        if (this.style === 'film') {
          if (k > 0) {
            const target = filmTarget(k, b);
            let step = geo.angDiff(b, target) * (1 - Math.exp(-h / BODY.bearTau));
            step = clamp(step, -BODY.maxTurn * h, BODY.maxTurn * h);
            b = normDeg(b + step);
          }
        } else if (this.style === 'bird') {
          b = STYLE.bird.driftSpan * Math.tanh((STYLE.bird.drift * (u[k] - B / 2)) / STYLE.bird.driftSpan);
        } else {
          b = normDeg(b0 + STYLE.orbit.rate * u[k]);
        }
        const bearing = this.style === 'orbit' ? b : normDeg(b + this._orbitOffset(u[k]));
        const zk = z + this.zoomScale + style.zoomOff + this.camZoom;
        let lon = lonOf(sx[k]), lat = latOf(sy[k]);
        if (shiftPx > 0) {
          const mpp = geo.metersPerPixel(lat, zk);
          const p = geo.dest(lat, lon, bearing, shiftPx * mpp);
          lon = p[0]; lat = p[1];
        }
        cLon[k] = lon; cLat[k] = lat; zoom[k] = zk; bear[k] = bearing;
      }

      this._body = { K, u, V, progS, progGS, cLon, cLat, zoom, bear, pitch: style.pitch };
    }

    _orbitOffset(u) {
      const us = this._hlU;
      if (!us || !us.length) return 0;
      const To = this._orbitDur;
      let off = 0;
      for (let k = 0; k < us.length; k++) {
        const s = (u - us[k]) / To + 0.5;
        if (s > 0 && s < 1) { const q = Math.sin(Math.PI * s); off += HL.orbitDeg * q * q; }
      }
      return off;
    }

    /* ----- pop-up windows (badge, place pill) and static strings ----- */

    _buildPopups() {
      const ph = this.phases;
      const show = this.settings.show;
      this._badges = [];
      if (show.stops !== false && this.stops.length) {
        const lastEnd = ph.outroStart + TL.outroHold;
        for (let j = 0; j < this.stops.length; j++) {
          const st = this.stops[j];
          if (st.off) continue;
          const start = this._vtOfV(this.P.V[st.a]) - POP.badgeLead;
          const end = Math.min(lastEnd, Math.max(this._vtOfV(this.P.V[st.b]), start + POP.badgeMin));
          const prev = this._badges[this._badges.length - 1];
          if (prev && start < prev.end) {
            // Overlap: the longer stop wins; a cut-short earlier badge must stay readable.
            if (st.dur <= prev.dur) continue;
            if (start - prev.start < POP.badgeKeepMin) this._badges.pop(); else prev.end = start;
          }
          this._badges.push({ start, end, dur: st.dur, text: 'Megálló · ' + T3.fmt.dur(st.dur) + (st.name ? ' · ' + st.name : '') });
        }
      }
      this._badgeStarts = this._badges.map((x) => x.start);

      this._places = [];
      if (show.place !== false) {
        for (const h of this.highlights) {
          if (h.kind === 'stop') continue;
          const text = h.kind === 'peak' && h.ele != null ? h.name + ' · ' + T3.fmt.m(Math.round(h.ele)) : h.name;
          this._places.push({ start: h.vt - HL.placeBefore, end: h.vt + HL.placeAfter, text });
        }
      }
      this._placeStarts = this._places.map((x) => x.start);
    }

    _buildStrings() {
      const tr = this.track, fmt = T3.fmt, st = tr.stats || {};
      const tz = this.settings.tz || tr.tz;
      this._tz = tz;
      const kmDec = this.dTot < 10000 ? 2 : 1;
      this._kmDec = kmDec;
      const dist = Number.isFinite(st.distance) ? st.distance : this.dTot;
      const dateLine = this.timed && Number.isFinite(tr.t0) ? fmt.date(tr.t0, tz) : null;
      const total = this.timed && Number.isFinite(st.total) ? st.total : null;
      this._title = {
        text: tr.name || '',
        sub: dateLine,
        stats: fmt.km(dist) + (total != null ? ' · ' + fmt.dur(total) : ''),
      };
      const rows = [['Táv', fmt.km(dist)]];
      if (total != null) rows.push(['Idő', fmt.dur(total)]);
      if (this.timed && Number.isFinite(st.moving)) rows.push(['Mozgásban', fmt.dur(st.moving)]);
      if (tr.ele && Number.isFinite(st.up)) rows.push(['Emelkedés', fmt.m(Math.round(st.up))]);
      if (tr.ele && Number.isFinite(st.maxEle)) rows.push(['Legmagasabb pont', fmt.m(Math.round(st.maxEle))]);
      const on = this.stops.filter((x) => !x.off);
      if (this.timed && on.length) rows.push(['Megállók', on.length + ' · ' + fmt.dur(on.reduce((a, x) => a + (x.dur || 0), 0))]);
      this._summaryRows = rows;
      this._distTotal = '/ ' + fmt.km(this.dTot, kmDec);
    }

    /* ----- cameras outside the body ----- */

    _ovAt(bearingDelta) {
      const ov = this.overview;
      return { mx: mercX(ov.center[0]), my: mercY(ov.center[1]), zoom: ov.zoom, pitch: ov.pitch, bearing: normDeg(ov.bearing + bearingDelta) };
    }
    _bodyCam(k) {
      const b = this._body;
      return { mx: mercX(b.cLon[k]), my: mercY(b.cLat[k]), zoom: b.zoom[k], pitch: b.pitch, bearing: b.bear[k] };
    }
    _blend(a, b, e) {
      const geo = T3.geo, cw = centerWeight(a.zoom, b.zoom, e);
      return {
        center: [lonOf(a.mx + (b.mx - a.mx) * cw), latOf(a.my + (b.my - a.my) * cw)],
        zoom: a.zoom + (b.zoom - a.zoom) * e,
        pitch: a.pitch + (b.pitch - a.pitch) * e,
        bearing: normDeg(geo.lerpAngle(a.bearing, b.bearing, e)),
      };
    }
    _flat(c) { return { center: [lonOf(c.mx), latOf(c.my)], zoom: c.zoom, pitch: c.pitch, bearing: c.bearing }; }

    _introCam(vt) {
      const I = this.phases.introEnd, hold = TL.introHold * I;
      const ov = this._ovAt(TL.driftIn * vt);
      if (vt <= hold) return this._flat(ov);
      return this._blend(ov, this._bodyCam(0), T3.ease.inOutCubic((vt - hold) / (I - hold)));
    }
    _outroCam(t) {
      const last = this._bodyCam(this._body.K - 1);
      if (t <= TL.outroHold) return this._flat(last);
      const ov = this._ovAt(TL.driftOut * (t - TL.outroHold));
      const s = (t - TL.outroHold) / TL.outroPull;
      if (s >= 1) return this._flat(ov);
      return this._blend(last, ov, T3.ease.inOutCubic(s));
    }

    /* ----- public API ----- */

    frameAt(vt) {
      const D = this.duration, ph = this.phases, tr = this.track, geo = T3.geo;
      vt = clamp(Number.isFinite(+vt) ? +vt : 0, 0, D);
      let cam, V, dS = null, gS = null;
      if (vt < ph.bodyStart) { cam = this._introCam(vt); V = 0; }
      else if (vt > ph.outroStart) { cam = this._outroCam(vt - ph.outroStart); V = this.P.Vtot; }
      else {
        const b = this._body, u = vt - ph.bodyStart;
        let k = Math.min(b.K - 2, Math.floor(u * this.fps));
        if (u >= b.u[k + 1]) k = Math.min(b.K - 2, k + 1);
        const span = b.u[k + 1] - b.u[k];
        const f = span > 0 ? clamp((u - b.u[k]) / span, 0, 1) : 0;
        cam = {
          center: [b.cLon[k] + (b.cLon[k + 1] - b.cLon[k]) * f, b.cLat[k] + (b.cLat[k + 1] - b.cLat[k]) * f],
          zoom: b.zoom[k] + (b.zoom[k + 1] - b.zoom[k]) * f,
          pitch: b.pitch,
          bearing: normDeg(geo.lerpAngle(b.bear[k], b.bear[k + 1], f)),
        };
        V = b.V[k] + (b.V[k + 1] - b.V[k]) * f;
        dS = b.progS[k] + (b.progS[k + 1] - b.progS[k]) * f;
        gS = b.progGS[k] + (b.progGS[k + 1] - b.progGS[k]) * f;
      }

      const p = this._atV(V);
      let dotLL = p;
      if (gS != null) { // smoothed progress, then the same snap toward a stop's centre as _atV
        dotLL = this._atGeo(gS);
        if (p.stop >= 0 && p.g > 0) {
          const st = this.stops[p.stop];
          dotLL = { lon: dotLL.lon + (st.lon - dotLL.lon) * p.g, lat: dotLL.lat + (st.lat - dotLL.lat) * p.g };
        }
      }
      const inBody = vt >= ph.bodyStart && vt <= ph.outroStart;
      const progress = vt < ph.bodyStart ? 0 : vt > ph.outroStart ? this.dTot : dS != null ? dS : this._interp(tr.d, p.i, p.f);
      const trackT = this.timed ? this._interp(tr.t, p.i, p.f) : null;

      return {
        vt,
        cam,
        dot: { lon: dotLL.lon, lat: dotLL.lat, i: p.i, f: p.f },
        progress,
        trackT,
        hud: this._hud(vt, p, progress, trackT, inBody),
        pulse: (vt / 1.6) % 1,
      };
    }

    trackTimeToVideo(dist) {
      const d = this.track.d, n = this.n, V = this.P.V;
      if (!(dist > d[0])) return this.phases.bodyStart;
      if (dist >= this.dTot) return this.phases.bodyEnd;
      const b = this._body;
      if (b && b.progS) { // invert the drawn (smoothed, monotone) progress, so a seek lands exactly there
        let lo = 0, hi = b.K - 1;
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (b.progS[m] >= dist) hi = m; else lo = m; }
        const span = b.progS[hi] - b.progS[lo];
        const f = span > 0 ? clamp((dist - b.progS[lo]) / span, 0, 1) : 1;
        return clamp(this.phases.bodyStart + b.u[lo] + (b.u[hi] - b.u[lo]) * f, this.phases.bodyStart, this.phases.bodyEnd);
      }
      // First point whose distance reaches `dist` (plateaus: stops, breaks).
      let lo = 0, hi = n - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (d[m] >= dist) hi = m; else lo = m; }
      const span = d[hi] - d[lo];
      const f = span > 0 ? (dist - d[lo]) / span : 1;
      return clamp(this._vtOfV(V[lo] + (V[hi] - V[lo]) * f), this.phases.bodyStart, this.phases.bodyEnd);
    }

    _hud(vt, p, progress, trackT, inBody) {
      const E = T3.ease, fmt = T3.fmt, ph = this.phases, D = this.duration, I = ph.introEnd;
      const tr = this.track, show = this.settings.show, on = (k) => show[k] !== false;
      const tOut = vt - ph.outroStart;

      // Title card (intro).
      let title = null;
      if (on('title')) {
        const a = Math.min(clamp((vt - TL.titleIn) / TL.titleFade, 0, 1), clamp((TL.titleOut * I - vt) / TL.titleFade, 0, 1));
        if (a > 0) title = { alpha: E.inOutSine(a), text: this._title.text, sub: this._title.sub, stats: this._title.stats };
      }

      // Summary card (outro).
      let summary = null;
      const summaryOn = on('summary');
      if (summaryOn && tOut > TL.summaryAt) {
        summary = { alpha: E.inOutSine(clamp((tOut - TL.summaryAt) / TL.summaryFade, 0, 1)), rows: this._summaryRows, title: this._title.text, sub: this._title.sub };
      }

      // Live panel: fades in during the fly-in, yields to the summary card in the outro.
      let liveA = vt < I ? E.smoothstep(TL.introHold * I, I, vt) : 1;
      if (summaryOn && tOut > 0) liveA = Math.min(liveA, 1 - E.smoothstep(TL.liveOutFrom, TL.liveOutTo, tOut));
      const stopNow = inBody && p.stop >= 0;
      let spd = null;
      if (this.timed && tr.spd) spd = stopNow || !inBody ? 0 : Math.max(0, this._interp(tr.spd, p.i, p.f));
      const ele = tr.ele ? this._interp(tr.ele, p.i, p.f) : null;
      const live = {
        alpha: liveA,
        clock: on('clock') && trackT != null && Number.isFinite(tr.t0) ? fmt.clock(tr.t0 + trackT * 1000, this._tz) : null,
        elapsed: on('elapsed') && trackT != null ? fmt.durShort(tr.tc ? this._interp(tr.tc, p.i, p.f) : trackT) : null,
        dist: on('dist') ? fmt.km(progress, this._kmDec) : null,
        distTotal: on('dist') ? this._distTotal : null,
        speed: on('speed') && spd != null ? fmt.speed(spd) : null,
        ele: on('ele') && ele != null && Number.isFinite(ele) ? fmt.m(Math.round(ele)) : null,
      };

      return {
        title,
        summary,
        live,
        badge: popAt(this._badges, this._badgeStarts, vt, E),
        place: popAt(this._places, this._placeStarts, vt, E),
        profile: { alpha: on('profile') && tr.ele ? liveA : 0, progress: this.dTot > 0 ? clamp(progress / this.dTot, 0, 1) : 0 },
        fade: vt < TL.fadeIn ? 1 - vt / TL.fadeIn : vt > D - TL.fadeOut ? (vt >= D - 1e-6 ? 1 : clamp((vt - (D - TL.fadeOut)) / TL.fadeOut, 0, 1)) : 0,
      };
    }
  }

  // Pop-in state of the window active at vt: alpha in 0.25 s with an outBack scale 0.8→1,
  // fade-out over the last 0.3 s.
  function popAt(wins, starts, vt, E) {
    if (!wins.length) return null;
    const k = lastStartBefore(starts, vt);
    if (k < 0) return null;
    const w = wins[k];
    if (vt >= w.end) return null;
    const x = clamp((vt - w.start) / POP.in, 0, 1);
    const alpha = Math.min(x, clamp((w.end - vt) / POP.out, 0, 1));
    if (alpha <= 0) return null;
    return { alpha, scale: 0.8 + 0.2 * E.outBack(x), text: w.text };
  }

  T3.Director = Director;
})();
