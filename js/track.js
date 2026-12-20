// js/track.js — Túra 3D v2: turns parsed RawFile tracks into one clean, analysed Track
// (cleaning pipeline, chronological merge, distance, speed, stops, stats, profile, trim, DEM fill).
//
// Contract notes:
// - Far-outlier filter (step 1) runs per raw track with radius max(50 km, 3 × p95 distance from the
//   median position), so long linear routes (> 100 km) are not cut while stray fixes still are.
// - Timestamp cleaning (step 2) keeps the longest strictly increasing subsequence of times: this drops
//   "t ≤ previous" points and isolated far-future / far-past outliers in one go. Points without time in
//   an otherwise timed track get a time interpolated between their timed neighbours.
// - Spike removal (step 3) also drops 2–3 point excursions (fast out, fast back, plausible A→C) and a
//   bad first/last fix of a segment; the spec's single-point rule runs as given (twice).
// - Elevation: values < −500 m or > 9000 m count as invalid like NaN; exact 0 is invalid unless the
//   track lies near sea level; a constant elevation (range < 0.5 m) counts as missing (→ DEM fill).
//   Untimed tracks use "within 100 m of route" instead of "within 10 s" for the jump rule.
// - Segment breaks: every break (between merged tracks and inside one file) is treated alike. A break
//   whose time gap is ≥ 180 s and < 6 h becomes a stop; a gap ≥ 6 h stays a plain break, no stop spans
//   it and it is left out of stats.total (the "compressed time"). Track.t keeps real seconds; the extra
//   Track.tc is t with those breaks left out (HUD elapsed). A stop across a break whose ends are
//   > 200 m apart is anchored at the end of the earlier recording, not at the hop's midpoint.
// - Mixed timed + untimed selection → the merged track is untimed (file order). All timed → sorted by
//   first timestamp; points of a later track that overlap the previous one in time are dropped.
// - Untimed tracks: stats.total/moving/avgMoving/maxSpeed/stopCount/stopTime are null, stops = [].
// - maxSpeed = max of spd (spd is already the ±15 s = 30 s window speed followed by median(5)); the
//   window always reaches the neighbours, and moving time allows steps up to 2 × the median interval
//   (≥ 60 s, ≤ 180 s), so sparse loggers (16–60 s per fix) do not read as standing still.
// - profile.ele[k] samples distance D·k/(n−1), k = 0…399.
// - T3.trim never throws: the range is clamped and widened to at least two points.
(function () {
  'use strict';
  const T3 = (globalThis.T3 = globalThis.T3 || {});

  const OUTLIER_MIN_RADIUS = 50000;   // m
  const SPIKE_SPEED = 25;             // m/s
  const GATE = 3;                     // m, distance gating
  const SPEED_HALF_WINDOW = 15;       // s
  const STOP_RADIUS = 50;             // m
  const STOP_MIN_RAW = 150;           // s, candidate stop
  const STOP_MERGE_GAP = 240;         // s
  const STOP_MERGE_DIST = 150;        // m
  const STOP_MIN = 180;               // s, kept stop
  const GAP_STOP_DIST = 200;          // m
  const LONG_BREAK = 6 * 3600;        // s
  const MOVING_MAX_DT = 60;           // s
  const MOVING_MIN_SPEED = 0.5;       // m/s
  const CLIMB_HYSTERESIS = 3;         // m
  const PROFILE_N = 400;
  const WPT_ROUTE_DIST = 2000;        // m
  const STOP_WPT_DIST = 400;          // m
  const DEM_MAX_SAMPLES = 3000;

  const RAD = Math.PI / 180;
  const dist = (lat1, lon1, lat2, lon2) => T3.geo.dist(lat1, lon1, lat2, lon2);

  // Equirectangular distance: fast and accurate to < 0.1 % for the short ranges it is used on.
  function near(lat1, lon1, lat2, lon2) {
    const x = (lon2 - lon1) * Math.cos((lat1 + lat2) * 0.5 * RAD);
    const y = lat2 - lat1;
    return Math.sqrt(x * x + y * y) * RAD * 6371008.8;
  }

  const validPos = (lon, lat) =>
    Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 &&
    !(Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6);

  function medianOf(arr) {
    const s = Float64Array.from(arr).sort();
    return s[s.length >> 1];
  }

  // ---------- point buffers used while cleaning (plain arrays, epoch-ms times) ----------

  const emptyBuf = () => ({ lon: [], lat: [], ele: [], t: [], seg: [] });

  function pushPoint(Q, lon, lat, ele, t, brk) {
    Q.seg.push(brk && Q.lon.length > 0 ? 1 : 0);
    Q.lon.push(lon); Q.lat.push(lat); Q.ele.push(ele); Q.t.push(t);
  }

  function flatten(rt) {
    const P = emptyBuf();
    for (const s of rt.segments || []) {
      let first = true;
      for (const p of s) {
        if (!p || !validPos(p.lon, p.lat)) continue;
        pushPoint(P, p.lon, p.lat, Number.isFinite(p.ele) ? p.ele : NaN, Number.isFinite(p.t) ? p.t : NaN, first);
        first = false;
      }
    }
    return P;
  }

  // Keeps points with keep[i]; a dropped segment start passes its break on to the next kept point.
  function compact(P, keep, times) {
    const Q = emptyBuf();
    const t = times || P.t;
    let brk = false;
    for (let i = 0; i < P.lon.length; i++) {
      if (P.seg[i]) brk = true;
      if (!keep[i]) continue;
      pushPoint(Q, P.lon[i], P.lat[i], P.ele[i], t[i], brk);
      brk = false;
    }
    return Q;
  }

  // Step 1b: points far from the track's median position.
  function dropFarOutliers(P) {
    const n = P.lon.length;
    if (n < 3) return P;
    const mLat = medianOf(P.lat), mLon = medianOf(P.lon);
    const dd = new Float64Array(n);
    for (let i = 0; i < n; i++) dd[i] = dist(mLat, mLon, P.lat[i], P.lon[i]);
    const sorted = Float64Array.from(dd).sort();
    const lim = Math.max(OUTLIER_MIN_RADIUS, 3 * sorted[Math.floor(0.95 * (n - 1))]);
    const keep = new Uint8Array(n);
    let all = true;
    for (let i = 0; i < n; i++) { keep[i] = dd[i] <= lim ? 1 : 0; if (!keep[i]) all = false; }
    return all ? P : compact(P, keep);
  }

  function untime(P) {
    P.t = P.t.map(() => NaN);
    return false;
  }

  // Step 2: returns true when the buffer stays timed (P is modified in place).
  function cleanTime(P) {
    const n = P.t.length;
    let finite = 0;
    for (let i = 0; i < n; i++) if (Number.isFinite(P.t[i])) finite++;
    if (finite < 2 || finite < n * 0.5) return untime(P);

    // Longest strictly increasing subsequence (patience sorting, O(n log n)).
    const tails = [];
    const prev = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const x = P.t[i];
      if (!Number.isFinite(x)) continue;
      let lo = 0, hi = tails.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (P.t[tails[m]] < x) lo = m + 1; else hi = m; }
      prev[i] = lo > 0 ? tails[lo - 1] : -1;
      tails[lo] = i;
    }
    if (tails.length < 2 || tails.length < n * 0.5) return untime(P);
    const inSeq = new Uint8Array(n);
    for (let k = tails[tails.length - 1]; k >= 0; k = prev[k]) inSeq[k] = 1;

    const keep = new Uint8Array(n);
    const T = P.t.slice();
    let last = -1;
    for (let i = 0; i < n; i++) {
      if (!inSeq[i]) continue;
      keep[i] = 1;
      if (last >= 0) {
        for (let j = last + 1; j < i; j++) {
          if (Number.isFinite(P.t[j])) continue; // timed but out of order → dropped
          T[j] = T[last] + (T[i] - T[last]) * (j - last) / (i - last);
          keep[j] = 1;
        }
      }
      last = i;
    }
    const Q = compact(P, keep, T);
    Object.assign(P, Q);
    return true;
  }

  // Step 3: GPS speed spikes (timed buffers only). Modifies P in place.
  function removeSpikes(P) {
    for (let iter = 0; iter < 2; iter++) {
      const n = P.lon.length;
      if (n < 3) return;
      const { lon, lat, t, seg } = P;
      const v = (i, j) => dist(lat[i], lon[i], lat[j], lon[j]) / ((t[j] - t[i]) / 1000);
      const keep = new Uint8Array(n).fill(1);
      let dropped = false;
      for (let i = 0; i < n; i++) {
        const segStart = i === 0 || seg[i];
        const segEnd = i === n - 1 || seg[i + 1];
        if (segStart && !segEnd) {
          // Bad first fix: fast jump into a segment that then continues at a normal pace.
          if (i + 2 < n && !seg[i + 2] && v(i, i + 1) > SPIKE_SPEED && v(i + 1, i + 2) <= SPIKE_SPEED &&
              dist(lat[i], lon[i], lat[i + 1], lon[i + 1]) > 200) { keep[i] = 0; dropped = true; }
          continue;
        }
        if (segEnd && !segStart) {
          if (i >= 2 && !seg[i - 1] && v(i - 1, i) > SPIKE_SPEED && v(i - 2, i - 1) <= SPIKE_SPEED &&
              dist(lat[i - 1], lon[i - 1], lat[i], lon[i]) > 200) { keep[i] = 0; dropped = true; }
          continue;
        }
        if (segStart || v(i - 1, i) <= SPIKE_SPEED) continue;
        if (v(i, i + 1) > SPIKE_SPEED) { keep[i] = 0; dropped = true; continue; }
        // 2–3 point excursion i…j−1: fast out, fast back, and i−1 → j is plausible.
        for (let j = i + 2; j <= i + 3 && j < n && !seg[j]; j++) {
          if (v(j - 1, j) > SPIKE_SPEED && v(i - 1, j) <= SPIKE_SPEED) {
            for (let k = i; k < j; k++) keep[k] = 0;
            dropped = true;
            break;
          }
        }
      }
      if (!dropped) return;
      Object.assign(P, compact(P, keep));
    }
  }

  // Segments that shrank to a single point are drawn as nothing and only confuse the camera.
  function dropSingletons(P) {
    const n = P.lon.length;
    if (n <= 2) return P;
    const keep = new Uint8Array(n).fill(1);
    let dropped = false;
    for (let i = 0; i < n; i++) {
      const start = i === 0 || P.seg[i];
      const end = i === n - 1 || P.seg[i + 1];
      if (start && end) { keep[i] = 0; dropped = true; }
    }
    return dropped ? compact(P, keep) : P;
  }

  function cleanRawTrack(rt) {
    let P = dropFarOutliers(flatten(rt));
    const timed = cleanTime(P);
    if (timed) removeSpikes(P);
    P = dropSingletons(P);
    return { P, timed };
  }

  // Step 8: merge cleaned buffers into one.
  function mergeBuffers(parts) {
    const allTimed = parts.every((p) => p.timed);
    if (allTimed) parts.sort((a, b) => a.P.t[0] - b.P.t[0] || a.index - b.index);
    else parts.sort((a, b) => a.index - b.index);
    const M = emptyBuf();
    let lastT = -Infinity;
    for (const { P } of parts) {
      let brk = true;
      for (let i = 0; i < P.lon.length; i++) {
        if (P.seg[i]) brk = true;
        if (allTimed && !(P.t[i] > lastT)) continue;
        pushPoint(M, P.lon[i], P.lat[i], P.ele[i], allTimed ? P.t[i] : NaN, brk);
        if (allTimed) lastT = P.t[i];
        brk = false;
      }
    }
    return { M, timed: allTimed };
  }

  // ---------- filters on typed arrays ----------

  function medianFilter(src, r) {
    const n = src.length, out = new Float64Array(n), buf = new Float64Array(2 * r + 1);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - r), b = Math.min(n - 1, i + r);
      let m = 0;
      for (let k = a; k <= b; k++) {            // insertion sort into buf[0..m)
        const x = src[k];
        let j = m++;
        while (j > 0 && buf[j - 1] > x) { buf[j] = buf[j - 1]; j--; }
        buf[j] = x;
      }
      out[i] = buf[m >> 1];
    }
    return out;
  }

  function meanFilter(src, r) {
    const n = src.length, out = new Float64Array(n);
    let sum = 0, lo = 0, hi = -1;
    for (let i = 0; i < n; i++) {
      const b = Math.min(n - 1, i + r), a = Math.max(0, i - r);
      while (hi < b) sum += src[++hi];
      while (lo < a) sum -= src[lo++];
      out[i] = sum / (hi - lo + 1);
    }
    return out;
  }

  // Fills NaN gaps linearly by index; leading/trailing gaps take the nearest value.
  function interpolateNaN(v) {
    const n = v.length;
    let last = -1;
    for (let i = 0; i < n; i++) {
      if (Number.isNaN(v[i])) continue;
      if (last < 0) for (let j = 0; j < i; j++) v[j] = v[i];
      else for (let j = last + 1; j < i; j++) v[j] = v[last] + (v[i] - v[last]) * (j - last) / (i - last);
      last = i;
    }
    if (last >= 0) for (let j = last + 1; j < n; j++) v[j] = v[last];
  }

  // ---------- step 4: elevation ----------

  function cleanElevation(raw, t, d) {
    const n = raw.length;
    let finiteNonZero = 0, lowland = 0;
    for (let i = 0; i < n; i++) {
      const e = raw[i];
      if (Number.isFinite(e) && e !== 0) { finiteNonZero++; if (Math.abs(e) < 30) lowland++; }
    }
    const zeroIsValid = finiteNonZero > 0 && lowland > finiteNonZero * 0.5;
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const e = raw[i];
      v[i] = Number.isFinite(e) && e > -500 && e < 9000 && (e !== 0 || zeroIsValid) ? e : NaN;
    }
    // Jumps: |Δ| > 50 m within 10 s (untimed: within 100 m of route) of the last accepted value.
    let ref = -1, valid = 0, lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) {
      if (Number.isNaN(v[i])) continue;
      if (ref >= 0 && Math.abs(v[i] - v[ref]) > 50 && (t ? t[i] - t[ref] <= 10 : d[i] - d[ref] <= 100)) {
        v[i] = NaN;
        continue;
      }
      ref = i; valid++;
      if (v[i] < lo) lo = v[i];
      if (v[i] > hi) hi = v[i];
    }
    if (valid < n * 0.3 || hi - lo < 0.5) return null;
    interpolateNaN(v);
    return meanFilter(medianFilter(v, 4), 6);
  }

  function elevationStats(ele) {
    let up = 0, down = 0, ref = ele[0], minEle = ele[0], maxEle = ele[0], maxEleIdx = 0;
    for (let i = 1; i < ele.length; i++) {
      const e = ele[i];
      if (e > ref + CLIMB_HYSTERESIS) { up += e - ref; ref = e; } else if (e < ref - CLIMB_HYSTERESIS) { down += ref - e; ref = e; }
      if (e < minEle) minEle = e;
      if (e > maxEle) { maxEle = e; maxEleIdx = i; }
    }
    return { up, down, minEle, maxEle, maxEleIdx };
  }

  // ---------- steps 5–6: distance and speed ----------

  function cumulativeDistance(lat, lon, seg) {
    const n = lat.length, d = new Float64Array(n);
    let anchor = 0;
    for (let i = 1; i < n; i++) {
      if (seg[i]) { d[i] = d[i - 1]; anchor = i; continue; }
      const s = dist(lat[anchor], lon[anchor], lat[i], lon[i]);
      if (s >= GATE) { d[i] = d[i - 1] + s; anchor = i; } else d[i] = d[i - 1];
    }
    return d;
  }

  // Display smoothing of the path: a Gaussian over distance along the track (sigma ~6 m), never across
  // segment breaks. GPS fixes wander a few metres; drawn raw, the line zigzags and the dot shivers sideways.
  // Distance-based (not index-based), so a sparse logger's corners are not cut. Ends of a segment stay put.
  const PATH_SIGMA = 6;
  function smoothPath(lat, lon, seg) {
    const n = lat.length, d = cumulativeDistance(lat, lon, seg);
    const oLat = Float64Array.from(lat), oLon = Float64Array.from(lon);
    const R = 3 * PATH_SIGMA, k2 = 1 / (2 * PATH_SIGMA * PATH_SIGMA);
    let s0 = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0 && seg[i]) s0 = i;
      let e = i;
      while (e + 1 < n && !seg[e + 1]) e++;
      if (i === s0 || i === e) continue;
      let w = 0, a = 0, o = 0;
      for (let k = i; k >= s0 && i - k <= 300 && d[i] - d[k] <= R; k--) { const x = Math.exp(-((d[i] - d[k]) ** 2) * k2); w += x; a += x * lat[k]; o += x * lon[k]; }
      for (let k = i + 1; k <= e && k - i <= 300 && d[k] - d[i] <= R; k++) { const x = Math.exp(-((d[k] - d[i]) ** 2) * k2); w += x; a += x * lat[k]; o += x * lon[k]; }
      oLat[i] = a / w; oLon[i] = o / w;
    }
    return { lat: oLat, lon: oLon };
  }

  function smoothedSpeed(t, d, seg) {
    const n = t.length, raw = new Float64Array(n);
    const segStart = new Int32Array(n), segEnd = new Int32Array(n);
    for (let i = 0; i < n; i++) segStart[i] = i === 0 || seg[i] ? i : segStart[i - 1];
    for (let i = n - 1; i >= 0; i--) segEnd[i] = i === n - 1 || seg[i + 1] ? i : segEnd[i + 1];
    let a = 0, b = 0;
    for (let i = 0; i < n; i++) {
      if (a < segStart[i]) a = segStart[i];
      while (t[i] - t[a] > SPEED_HALF_WINDOW) a++;
      if (b < i) b = i;
      while (b < segEnd[i] && t[b + 1] - t[i] <= SPEED_HALF_WINDOW) b++;
      // Sparse logging (> 15 s apart): the window still reaches the neighbours in the segment.
      const wa = Math.min(a, Math.max(segStart[i], i - 1)), wb = Math.max(b, Math.min(segEnd[i], i + 1));
      const dt = t[wb] - t[wa];
      raw[i] = dt > 0 ? (d[wb] - d[wa]) / dt : 0;
    }
    return medianFilter(raw, 2);
  }

  // Elapsed seconds with every ≥ 6 h break left out (the "compressed time" of stats.total).
  function compressedTime(t, seg) {
    if (!t) return null;
    const n = t.length, tc = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const dt = t[i] - t[i - 1];
      tc[i] = tc[i - 1] + (seg[i] && dt >= LONG_BREAK ? 0 : dt);
    }
    return tc;
  }

  // ---------- step 7: stops ----------

  function centroid(lat, lon, a, b) {
    let sa = 0, so = 0;
    for (let k = a; k <= b; k++) { sa += lat[k]; so += lon[k]; }
    return { lat: sa / (b - a + 1), lon: so / (b - a + 1) };
  }

  // brk[i] = 1 when i starts a segment after a ≥ 6 h gap: nothing may span it.
  function longBreaks(t, seg) {
    const n = t.length, brkSum = new Int32Array(n);
    for (let i = 1; i < n; i++) brkSum[i] = brkSum[i - 1] + (seg[i] && t[i] - t[i - 1] >= LONG_BREAK ? 1 : 0);
    return brkSum; // prefix sum: a break lies in (a, b] iff brkSum[b] > brkSum[a]
  }

  function findStops(lat, lon, t, seg) {
    const n = lat.length;
    const brkSum = longBreaks(t, seg);
    const cand = [];
    // Radius stops: stay within 50 m of the first point for ≥ 150 s.
    for (let i = 0; i < n - 1;) {
      let j = i + 1;
      while (j < n && brkSum[j] === brkSum[i] && near(lat[i], lon[i], lat[j], lon[j]) <= STOP_RADIUS) j++;
      if (t[j - 1] - t[i] >= STOP_MIN_RAW) { cand.push({ a: i, b: j - 1 }); i = j - 1; } else i++;
    }
    // Gap stops: recording paused (little movement) or a break between recordings shorter than 6 h.
    for (let i = 1; i < n; i++) {
      const gap = t[i] - t[i - 1];
      if (gap < STOP_MIN) continue;
      if (seg[i] ? gap < LONG_BREAK : near(lat[i - 1], lon[i - 1], lat[i], lon[i]) < GAP_STOP_DIST) cand.push({ a: i - 1, b: i });
    }
    cand.sort((x, y) => x.a - y.a || x.b - y.b);

    const out = [];
    for (const c of cand) {
      const last = out[out.length - 1];
      if (last && brkSum[c.a] === brkSum[last.b]) {
        if (c.a <= last.b) { if (c.b > last.b) { last.b = c.b; last.c = null; } continue; }
        if (t[c.a] - t[last.b] < STOP_MERGE_GAP) {
          last.c = last.c || centroid(lat, lon, last.a, last.b);
          const cc = centroid(lat, lon, c.a, c.b);
          if (near(last.c.lat, last.c.lon, cc.lat, cc.lon) < STOP_MERGE_DIST) { last.b = c.b; last.c = null; continue; }
        }
      }
      out.push({ a: c.a, b: c.b, c: null });
    }
    return out
      .filter((s) => t[s.b] - t[s.a] >= STOP_MIN)
      .map((s) => makeStop(lat, lon, t, seg, s.a, s.b, null));
  }

  // A stop that spans a segment break whose ends are > 200 m apart (a drive between two
  // recordings) is anchored in the earlier recording, never at an off-route midpoint.
  function makeStop(lat, lon, t, seg, a, b, name) {
    let e = b;
    for (let k = a + 1; k <= b; k++) {
      if (seg[k] && near(lat[k - 1], lon[k - 1], lat[k], lon[k]) > GAP_STOP_DIST) { e = k - 1; break; }
    }
    const c = centroid(lat, lon, a, e);
    return { a, b, dur: t[b] - t[a], lat: c.lat, lon: c.lon, name };
  }

  function nameStops(stops, wpts) {
    for (const s of stops) {
      let best = STOP_WPT_DIST, name = null;
      for (const w of wpts) {
        if (!w.name || !String(w.name).trim()) continue; // unnamed waypoints name nothing
        const dd = near(s.lat, s.lon, w.lat, w.lon);
        if (dd <= best) { best = dd; name = String(w.name).trim(); }
      }
      s.name = name;
    }
  }

  // ---------- assembly: stats, profile, bbox, waypoints ----------

  function buildProfile(d, ele) {
    const out = new Float32Array(PROFILE_N);
    if (!ele) return out;
    const n = d.length, D = d[n - 1];
    let i = 0;
    for (let k = 0; k < PROFILE_N; k++) {
      const dd = D * k / (PROFILE_N - 1);
      while (i < n - 2 && d[i + 1] <= dd) i++;
      const span = d[i + 1] - d[i];
      const f = span > 0 ? Math.min(1, Math.max(0, (dd - d[i]) / span)) : 0;
      out[k] = n > 1 ? ele[i] + (ele[i + 1] - ele[i]) * f : ele[0];
    }
    return out;
  }

  function routeWaypoints(wpts, lat, lon) {
    const out = [];
    for (const w of wpts || []) {
      if (!w || !validPos(w.lon, w.lat)) continue;
      for (let i = 0; i < lat.length; i++) {
        if (near(w.lat, w.lon, lat[i], lon[i]) <= WPT_ROUTE_DIST) { out.push(w); break; }
      }
    }
    return out;
  }

  function applyElevationStats(tr) {
    const st = tr.stats;
    if (tr.ele) Object.assign(st, elevationStats(tr.ele));
    else Object.assign(st, { up: null, down: null, minEle: null, maxEle: null, maxEleIdx: null });
    tr.profile = { n: PROFILE_N, ele: buildProfile(tr.d, tr.ele) };
  }

  // Computes everything derived from the core arrays (used by buildTrack and trim).
  function finish(tr, wptSource) {
    const { n, lon, lat, t, d, spd, seg, stops } = tr;
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    for (let i = 0; i < n; i++) {
      if (lon[i] < minLon) minLon = lon[i];
      if (lon[i] > maxLon) maxLon = lon[i];
      if (lat[i] < minLat) minLat = lat[i];
      if (lat[i] > maxLat) maxLat = lat[i];
    }
    tr.bbox = [[minLon, minLat], [maxLon, maxLat]];
    tr.wpts = routeWaypoints(wptSource, lat, lon);
    nameStops(stops, tr.wpts);

    const distance = d[n - 1];
    const st = { distance, total: null, moving: null, avgMoving: null, maxSpeed: null, stopCount: null, stopTime: null };
    if (t) {
      const inStop = new Uint8Array(n); // inStop[i] = 1 → the step (i−1 → i) is inside a stop
      let stopTime = 0;
      for (const s of stops) { stopTime += s.dur; for (let k = s.a + 1; k <= s.b; k++) inStop[k] = 1; }
      // Sparse loggers (one fix per 30–60 s+) still count as moving: the step limit follows
      // twice the median sample interval, at most the shortest stop.
      const steps = [];
      for (let i = 1; i < n; i++) if (!seg[i]) steps.push(t[i] - t[i - 1]);
      const maxDt = steps.length ? Math.min(STOP_MIN, Math.max(MOVING_MAX_DT, 2 * medianOf(steps))) : MOVING_MAX_DT;
      let total = t[n - 1], moving = 0, maxSpeed = 0;
      for (let i = 1; i < n; i++) {
        const dt = t[i] - t[i - 1];
        if (seg[i] && dt >= LONG_BREAK) total -= dt;
        if (dt < maxDt && !inStop[i] && spd[i] > MOVING_MIN_SPEED) moving += dt;
      }
      for (let i = 0; i < n; i++) if (spd[i] > maxSpeed) maxSpeed = spd[i];
      Object.assign(st, {
        total, moving, maxSpeed,
        avgMoving: moving > 0 ? distance / moving : null,
        stopCount: stops.length, stopTime,
      });
    }
    tr.stats = st;
    applyElevationStats(tr);
    return tr;
  }

  // ---------- names ----------

  const MONTHS = '(?:jan(?:uary|uár)?|feb(?:ruary|ruár)?|febr|mar(?:ch)?|márc(?:ius)?|apr(?:il)?|ápr(?:ilis)?|may|máj(?:us)?|' +
    'jun(?:e)?|jún(?:ius)?|jul(?:y)?|júl(?:ius)?|aug(?:ust|usztus)?|sep(?:t(?:ember)?)?|szept(?:ember)?|' +
    'oct(?:ober)?|okt(?:óber)?|nov(?:ember)?|dec(?:ember)?)';
  const NAME_JUNK = [
    new RegExp('\\b\\d{4}[-./]\\d{1,2}[-./]\\d{1,2}\\.?(?:[T ]\\d{1,2}[:.]\\d{2}(?:[:.]\\d{2})?(?:\\.\\d+)?Z?)?', 'gi'),
    /\b\d{1,2}[-./]\d{1,2}[-./]\d{2,4}\.?/g,
    new RegExp('\\b\\d{4}\\.?\\s+' + MONTHS + '\\.?\\s+\\d{1,2}\\.?', 'gi'),
    new RegExp('\\b\\d{1,2}\\.?\\s+' + MONTHS + '\\.?,?\\s+\\d{4}\\b', 'gi'),
    new RegExp('\\b' + MONTHS + '\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b', 'gi'),
    /\b\d{1,2}:\d{2}(?::\d{2})?\b/g,
    /\b\d{5,}\b/g,
  ];
  const GENERIC_NAME = /^(?:track|route|activity|untitled|névtelen|útvonal|nyomvonal|pont|túra|új útvonal|rögzített útvonal|recorded track)?$/i;

  function cleanName(s) {
    let x = String(s || '').replace(/_+/g, ' ');
    for (const re of NAME_JUNK) x = x.replace(re, ' ');
    x = x.replace(/\s+/g, ' ').replace(/^[\s\-–—,.:;|/()]+|[\s\-–—,.:;|/(]+$/g, '').trim();
    return GENERIC_NAME.test(x) ? '' : x;
  }

  // ---------- public API ----------

  // The contract's third `opts` argument is reserved; nothing is configurable yet.
  T3.buildTrack = function buildTrack(raw, selection) {
    const tracks = (raw && raw.tracks) || [];
    const idx = Array.from(new Set(selection || [])).filter((i) => Number.isInteger(i) && i >= 0 && i < tracks.length).sort((a, b) => a - b);
    if (!idx.length) throw new T3.UserError('Válassz ki legalább egy útvonalat.');

    const parts = [];
    for (const index of idx) {
      const { P, timed } = cleanRawTrack(tracks[index]);
      if (P.lon.length >= 2) parts.push({ P, timed, index });
    }
    const { M, timed } = mergeBuffers(parts);
    const n = M.lon.length;
    if (n < 2) throw new T3.UserError('Ebben az útvonalban túl kevés használható pont van.');

    const seg = Uint8Array.from(M.seg);
    const { lat, lon } = smoothPath(Float64Array.from(M.lat), Float64Array.from(M.lon), seg);
    const t0 = timed ? M.t[0] : null;
    const t = timed ? Float64Array.from(M.t, (x) => (x - t0) / 1000) : null;
    const d = cumulativeDistance(lat, lon, seg);
    const ele = cleanElevation(Float64Array.from(M.ele), t, d);
    const spd = timed ? smoothedSpeed(t, d, seg) : null;
    const stops = timed ? findStops(lat, lon, t, seg) : [];

    const tr = {
      name: cleanName(raw.name) || cleanName(tracks[idx[0]].name) || 'Túra',
      n, lon, lat, t, t0, tc: compressedTime(t, seg),
      tz: T3.tz.guess(lat[0], lon[0]),
      d, ele, eleSource: ele ? 'gps' : null, spd, seg, stops,
      wpts: [], timed,
      stats: null, bbox: null, profile: null,
    };
    return finish(tr, raw.wpts);
  };

  T3.trim = function trim(track, dStart, dEnd) {
    const { n, d } = track;
    const D = d[n - 1];
    const s0 = Math.max(0, Math.min(D, Number(dStart) || 0));
    const s1 = Math.max(s0, Math.min(D, Number.isFinite(Number(dEnd)) ? Number(dEnd) : D));
    let a = 0, b = n - 1;
    if (s0 > 0) { while (a < n - 1 && d[a + 1] <= s0) a++; }        // last point at or before the start
    if (s1 < D) { b = a; while (b < n - 1 && d[b] < s1) b++; }       // first point at or after the end
    if (b <= a) { b = Math.min(n - 1, a + 1); a = Math.max(0, b - 1); }

    const sl = (arr) => (arr ? arr.slice(a, b + 1) : null);
    const t = track.t ? track.t.slice(a, b + 1) : null;
    if (t) { const base = t[0]; for (let i = 0; i < t.length; i++) t[i] -= base; }
    const dd = d.slice(a, b + 1);
    const base = dd[0];
    for (let i = 0; i < dd.length; i++) dd[i] -= base;
    const seg = track.seg.slice(a, b + 1);
    seg[0] = 0;
    const lat = sl(track.lat), lon = sl(track.lon);

    const stops = [];
    if (t) {
      for (const s of track.stops) {
        const sa = Math.max(a, s.a) - a, sb = Math.min(b, s.b) - a;
        if (sb <= sa || t[sb] - t[sa] < STOP_MIN) continue;
        stops.push(makeStop(lat, lon, t, seg, sa, sb, null));
      }
    }
    const tr = {
      name: track.name, n: b - a + 1, lon, lat, t, tc: compressedTime(t, seg),
      t0: track.t0 != null && track.t ? track.t0 + track.t[a] * 1000 : null,
      tz: track.tz, d: dd, ele: sl(track.ele), eleSource: track.eleSource, spd: sl(track.spd), seg, stops,
      wpts: [], timed: track.timed, stats: null, bbox: null, profile: null,
    };
    return finish(tr, track.wpts);
  };

  T3.sampleElevation = T3.sampleElevation || null;

  T3.fillElevation = async function fillElevation(track) {
    if (!track || track.ele || typeof T3.sampleElevation !== 'function' || track.n < 2) return track;
    const { n, d, seg } = track;
    // Sample the DEM roughly every `step` metres of route (plus segment starts and the end point).
    const step = Math.max(20, d[n - 1] / DEM_MAX_SAMPLES);
    const pick = [0];
    for (let i = 1; i < n; i++) if (seg[i] || d[i] - d[pick[pick.length - 1]] >= step || i === n - 1) pick.push(i);
    const lons = Float64Array.from(pick, (i) => track.lon[i]);
    const lats = Float64Array.from(pick, (i) => track.lat[i]);
    let vals;
    try {
      vals = await T3.sampleElevation(lons, lats);
    } catch (e) {
      return track; // network/DEM trouble: the track simply stays without elevation
    }
    if (!vals || vals.length !== pick.length || track.ele) return track;
    const v = Float64Array.from(vals, (x) => (Number.isFinite(x) && x > -500 && x < 9000 ? x : NaN));
    let valid = 0;
    for (let k = 0; k < v.length; k++) if (!Number.isNaN(v[k])) valid++;
    if (valid < v.length * 0.3) return track;
    interpolateNaN(v);
    const sm = v.length >= 3 ? meanFilter(v, 1) : v;

    // Expand to every point: linear in route distance between samples (by index on stationary stretches).
    const ele = new Float64Array(n);
    for (let k = 0; k < pick.length; k++) {
      const i0 = pick[k], i1 = k + 1 < pick.length ? pick[k + 1] : i0;
      ele[i0] = sm[k];
      const span = d[i1] - d[i0];
      for (let i = i0 + 1; i < i1; i++) {
        const f = span > 0 ? (d[i] - d[i0]) / span : (i - i0) / (i1 - i0);
        ele[i] = sm[k] + (sm[k + 1] - sm[k]) * f;
      }
    }
    track.ele = ele;
    track.eleSource = 'dem';
    applyElevationStats(track);
    return track;
  };

  // ---------- picker helpers ----------

  T3.trackInfo = function trackInfo(rt) {
    let points = 0, withTime = 0, start = null, end = null, distance = 0;
    for (const s of (rt && rt.segments) || []) {
      let pLat = NaN, pLon = NaN, pT = NaN;
      for (const p of s) {
        if (!p || !validPos(p.lon, p.lat)) continue;
        points++;
        const tt = Number.isFinite(p.t) ? p.t : NaN;
        if (!Number.isNaN(tt)) {
          withTime++;
          if (start === null || tt < start) start = tt;
          if (end === null || tt > end) end = tt;
        }
        if (!Number.isNaN(pLat)) {
          const step = dist(pLat, pLon, p.lat, p.lon);
          const dt = (tt - pT) / 1000;
          if (!(dt > 0 && step / dt > SPIKE_SPEED)) distance += step; // NaN dt (untimed) → counted
        }
        pLat = p.lat; pLon = p.lon; pT = tt;
      }
    }
    const timed = points >= 2 && withTime >= points * 0.5 && end > start;
    return { points, timed, start: timed ? start : null, end: timed ? end : null, distance };
  };

  function firstPoint(rt) {
    for (const s of rt.segments || []) for (const p of s) if (p && validPos(p.lon, p.lat)) return p;
    return null;
  }

  function dayKey(ms, tz) {
    const opts = { year: 'numeric', month: '2-digit', day: '2-digit' };
    try {
      return new Intl.DateTimeFormat('en-CA', Object.assign({ timeZone: tz }, opts)).format(ms);
    } catch (e) {
      return new Intl.DateTimeFormat('en-CA', Object.assign({ timeZone: 'UTC' }, opts)).format(ms);
    }
  }

  T3.defaultSelection = function defaultSelection(raw) {
    const tracks = (raw && raw.tracks) || [];
    const infos = tracks.map((rt) => T3.trackInfo(rt));
    // Files often collect years of rides: prefer the longest timed ride of the latest year
    // (start within 365 days of the newest timed track), not an old one that happens to be longer.
    let newest = -Infinity;
    infos.forEach((inf) => { if (inf.timed && inf.points >= 2 && inf.start > newest) newest = inf.start; });
    const recent = (inf) => inf.start >= newest - 365 * 86400000;
    let longest = -1, longestTimed = -1;
    infos.forEach((inf, i) => {
      if (inf.points < 2) return;
      if (longest < 0 || inf.distance > infos[longest].distance) longest = i;
      if (inf.timed && recent(inf) && (longestTimed < 0 || inf.distance > infos[longestTimed].distance)) longestTimed = i;
    });
    if (longestTimed < 0) return longest < 0 ? [] : [longest];
    const p = firstPoint(tracks[longestTimed]);
    const tz = T3.tz.guess(p.lat, p.lon);
    const day = dayKey(infos[longestTimed].start, tz);
    const group = [];
    infos.forEach((inf, i) => { if (inf.timed && inf.points >= 2 && dayKey(inf.start, tz) === day) group.push(i); });
    return group.sort((x, y) => infos[x].start - infos[y].start || x - y);
  };
})();
