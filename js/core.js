// Túra 3D v2 — core: the window.T3 namespace, geo math, easing, Hungarian
// formatting, time-zone guess, storage, script loader, event bus, constants
// and settings. Must load right after vendor/maplibre-gl.js; depends on nothing.
//
// Contract notes:
// - fmt.* never throw: null / NaN / non-finite input gives '–' (en dash).
// - Thousands grouping is ALWAYS applied (hu-HU's CLDR default leaves 4-digit
//   numbers ungrouped: '1234'); the group separator is U+00A0 (no-break space),
//   the number–unit separator is a plain space: fmt.m(1234) === '1 234 m'.
// - fmt.km keeps trailing zeros ('5,00 km', '12,0 km') so HUD values don't jitter.
// - fmt.dur rounds to whole minutes from 60 s up; fmt.durShort truncates (running clock).
// - fmt.clock uses a 2-digit hour ('09:05') for a constant-width HUD clock.
// - An unknown time-zone name falls back to the browser's zone (never throws).
// - geo.lerpAngle returns an unwrapped angle (a + shortest diff · f), so EMA-style
//   smoothing stays continuous across ±180°. MapLibre accepts any bearing.
// - Additions beyond SPEC: geo.lonFromMercX / geo.latFromMercY (inverse mercator,
//   for mercator-space camera interpolation), tz.valid(name), store.set returns
//   a success boolean and store.set(key, undefined) removes the key, bus.on returns
//   an unsubscribe function, T3.settings = { merge(saved), RANGES }.
// - tz.guess: coarse polygons where the UTC offset changes (CET | EET | MSK lines:
//   RO, MD, UA, BG, GR, BY, PL east, HU), boxes for the rest of the EET/MSK fringe,
//   then for the CET block the nearest of a list of city anchors (offsets are
//   identical there, only the zone name is chosen). Border accuracy ≈ 5–15 km;
//   the UI lets the user override. Outside Central/Eastern Europe → browser zone.
(function () {
  'use strict';

  const T3 = (window.T3 = window.T3 || {});
  T3.version = '2.0.0';

  /** An error whose message is Hungarian, user-facing, shown as-is. */
  T3.UserError = class UserError extends Error {
    constructor(message, options) {
      super(message, options);
      this.name = 'UserError';
    }
  };

  const DEG = Math.PI / 180;
  const MAX_MERC_LAT = 85.0511287798066;
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

  /** Wraps an angle to [-180, 180). */
  const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

  function deepFreeze(obj) {
    for (const v of Object.values(obj)) if (v && typeof v === 'object') deepFreeze(v);
    return Object.freeze(obj);
  }

  const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

  // ---------------------------------------------------------------- geo
  const geo = {
    R: 6371008.8,

    /** Haversine distance in metres. */
    dist(lat1, lon1, lat2, lon2) {
      const p1 = lat1 * DEG;
      const p2 = lat2 * DEG;
      const sdp = Math.sin((p2 - p1) / 2);
      const sdl = Math.sin(((lon2 - lon1) * DEG) / 2);
      const h = sdp * sdp + Math.cos(p1) * Math.cos(p2) * sdl * sdl;
      return 2 * geo.R * Math.asin(Math.min(1, Math.sqrt(h)));
    },

    /** Initial great-circle bearing, degrees in [-180, 180). */
    bearing(lat1, lon1, lat2, lon2) {
      const p1 = lat1 * DEG;
      const p2 = lat2 * DEG;
      const dl = (lon2 - lon1) * DEG;
      const y = Math.sin(dl) * Math.cos(p2);
      const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
      return wrap180(Math.atan2(y, x) / DEG);
    },

    /** Destination point after `distM` metres on `bearingDeg`. Returns [lon, lat]. */
    dest(lat, lon, bearingDeg, distM) {
      const d = distM / geo.R;
      const th = bearingDeg * DEG;
      const p1 = lat * DEG;
      const sinP2 = clamp(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(th), -1, 1);
      const p2 = Math.asin(sinP2);
      const l2 = lon * DEG + Math.atan2(Math.sin(th) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * sinP2);
      return [wrap180(l2 / DEG), p2 / DEG];
    },

    /** Shortest signed turn from a to b, degrees in (-180, 180]. */
    angDiff(a, b) {
      const d = wrap180(b - a);
      return d === -180 ? 180 : d;
    },

    /** Interpolates along the shortest arc; result is not wrapped (see contract notes). */
    lerpAngle(a, b, f) {
      return a + geo.angDiff(a, b) * f;
    },

    /** Web-mercator x in 0..1. */
    mercX(lon) {
      return (lon + 180) / 360;
    },

    /** Web-mercator y in 0..1 (0 = north edge). */
    mercY(lat) {
      const s = Math.sin(clamp(lat, -MAX_MERC_LAT, MAX_MERC_LAT) * DEG);
      return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    },

    lonFromMercX(x) {
      return x * 360 - 180;
    },

    latFromMercY(y) {
      return (360 / Math.PI) * Math.atan(Math.exp((0.5 - y) * 2 * Math.PI)) - 90;
    },

    /** Ground metres per CSS pixel for MapLibre's 512-px world. */
    metersPerPixel(lat, zoom) {
      return (40075016.686 * Math.cos(lat * DEG)) / (512 * Math.pow(2, zoom));
    },
  };
  T3.geo = geo;

  // ---------------------------------------------------------------- easing
  // Easing functions take t in [0, 1] (clamped); outBack overshoots above 1.
  const unit = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t);
  T3.ease = {
    linear: (t) => unit(t),
    inCubic: (t) => {
      t = unit(t);
      return t * t * t;
    },
    outCubic: (t) => {
      t = 1 - unit(t);
      return 1 - t * t * t;
    },
    inOutCubic: (t) => {
      t = unit(t);
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    },
    inOutSine: (t) => (1 - Math.cos(Math.PI * unit(t))) / 2,
    outBack: (t) => {
      const c1 = 1.70158;
      const u = unit(t) - 1;
      return 1 + (c1 + 1) * u * u * u + c1 * u * u;
    },
    smoothstep(e0, e1, x) {
      if (e0 === e1) return x < e0 ? 0 : 1;
      const t = clamp((x - e0) / (e1 - e0), 0, 1);
      return t * t * (3 - 2 * t);
    },
    clamp,
    lerp: (a, b, f) => a + (b - a) * f,
  };

  // ---------------------------------------------------------------- time zones
  const ZONE_ALIASES = { 'Europe/Kyiv': 'Europe/Kiev', 'Europe/Kiev': 'Europe/Kyiv' };
  const zoneCache = new Map();

  function zoneSupported(name) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: name });
      return true;
    } catch (e) {
      return false;
    }
  }

  /** The name itself if this browser knows it, else a known alias, else null. */
  function validZone(name) {
    if (typeof name !== 'string' || !name) return null;
    if (zoneCache.has(name)) return zoneCache.get(name);
    let ok = zoneSupported(name) ? name : null;
    if (!ok && ZONE_ALIASES[name] && zoneSupported(ZONE_ALIASES[name])) ok = ZONE_ALIASES[name];
    zoneCache.set(name, ok);
    return ok;
  }

  function browserZone() {
    let z = null;
    try {
      z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch (e) {
      /* very old engine: fall through */
    }
    return validZone(z) || 'UTC';
  }

  // Border polylines as flat [lat, lon, lat, lon, …] lists, shared by neighbouring
  // polygons so the offset-changing borders are traced once.
  const HU_RO = [46.12, 20.26, 46.16, 20.68, 46.28, 21.06, 46.63, 21.32, 46.85, 21.55, 47.11, 21.79,
    47.37, 22.0, 47.54, 22.08, 47.72, 22.385, 47.87, 22.77, 47.96, 22.89]; // S → N
  const RS_RO = [46.12, 20.26, 45.8, 20.66, 45.47, 20.87, 45.265, 21.285, 45.12, 21.47, 44.88, 21.56,
    44.79, 21.36, 44.7, 21.65, 44.64, 21.9, 44.49, 22.12, 44.7, 22.4, 44.62, 22.63, 44.35, 22.56,
    44.22, 22.68]; // N → S (Danube from Bazias to the Timok mouth)
  const RO_BG = [44.22, 22.68, 43.99, 22.95, 43.77, 23.96, 43.7, 24.8, 43.62, 25.37, 43.88, 25.97,
    44.06, 26.64, 44.12, 27.27, 43.74, 28.58]; // W → E
  const RO_UA = [47.96, 22.89, 47.98, 23.3, 47.94, 23.9, 47.95, 24.3, 47.73, 24.9, 47.75, 25.1,
    47.97, 26.05, 48.0, 26.2, 48.27, 26.7]; // W → E
  const RO_MD = [48.27, 26.7, 47.8, 27.22, 47.2, 27.8, 46.8, 28.12, 46.4, 28.15, 45.9, 28.15, 45.47, 28.2]; // N → S (Prut)
  const RO_DELTA = [45.47, 28.2, 45.33, 28.85, 45.42, 29.3, 45.25, 29.75]; // W → E (Danube, Chilia arm)
  const HU_UA = [48.39, 22.15, 48.3, 22.32, 48.16, 22.55, 48.1, 22.83, 47.96, 22.89]; // N → S
  const SK_UA = [49.09, 22.56, 48.65, 22.26, 48.39, 22.15]; // N → S
  const PL_UA = [51.55, 23.62, 51.17, 23.83, 50.86, 24.13, 50.55, 24.05, 50.26, 23.62, 49.8, 22.99,
    49.48, 22.7, 49.09, 22.56]; // N → S
  const PL_BY = [51.55, 23.62, 52.08, 23.66, 52.7, 23.94, 53.3, 23.85, 53.5, 23.66, 53.89, 23.51]; // S → N
  const BY_UA = [51.55, 23.62, 51.65, 24.3, 51.92, 25.2, 51.9, 26.5, 51.5, 27.5, 51.6, 28.5, 51.45, 29.8,
    51.5, 30.6, 52.1, 31.4, 52.37, 31.78]; // W → E
  const BG_WEST = [44.22, 22.68, 43.89, 22.4, 43.55, 22.5, 43.38, 22.7, 43.0, 22.83, 42.8, 22.48, 42.6, 22.55,
    42.45, 22.6, 42.33, 22.36, 42.23, 22.47, 42.0, 22.88, 41.75, 22.95, 41.41, 22.92, 41.33, 22.95]; // N → S (RS, MK)
  const BG_GR = [41.33, 22.95, 41.42, 23.6, 41.57, 24.1, 41.47, 24.65, 41.38, 25.2, 41.3, 25.9, 41.56, 26.1,
    41.72, 26.36]; // W → E

  const rev = (line) => {
    const out = [];
    for (let i = line.length - 2; i >= 0; i -= 2) out.push(line[i], line[i + 1]);
    return out;
  };
  const poly = (...parts) => [].concat(...parts);
  const box = (s, w, n, e) => [s, w, s, e, n, e, n, w];

  // First match wins: offset-changing countries first, CET handled afterwards.
  const ZONE_REGIONS = [
    ['Europe/Chisinau', poly(RO_MD, [45.6, 28.45, 46.0, 28.9, 46.4, 30.1, 46.6, 30.15, 47.0, 29.95, 47.5, 29.4,
      47.95, 29.2, 48.2, 28.45, 48.44, 27.8, 48.49, 27.55])],
    ['Europe/Bucharest', poly(HU_RO, RO_UA, RO_MD, RO_DELTA, [45.0, 30.2, 44.0, 29.2, 43.74, 28.9],
      rev(RO_BG), rev(RS_RO))],
    ['Europe/Simferopol', box(44.38, 32.45, 46.0, 36.7)],
    ['Europe/Kyiv', poly(BY_UA, [52.35, 33.8, 52.2, 34.3, 51.6, 34.4, 51.25, 35.35, 50.4, 36.2, 50.3, 37.6,
      50.0, 38.2, 49.9, 39.8, 49.55, 40.2, 48.8, 39.75, 48.2, 39.95, 47.85, 38.3, 47.1, 38.2, 46.6, 37.6,
      45.3, 36.7, 44.3, 34.0, 45.4, 32.5, 45.0, 31.0], rev(RO_DELTA), rev(RO_MD), rev(RO_UA), rev(HU_UA),
      rev(SK_UA), rev(PL_UA))],
    ['Europe/Sofia', poly(BG_WEST, BG_GR, [41.95, 26.55, 41.97, 27.55, 41.97, 28.02, 42.3, 28.3, 43.2, 28.3,
      43.74, 28.9], rev(RO_BG))],
    ['Europe/Athens', poly(BG_GR, [41.66, 26.5, 41.3, 26.33, 40.92, 26.32, 40.73, 26.03, 40.55, 25.95,
      40.25, 25.65, 39.8, 25.55, 39.42, 25.9, 39.25, 26.62, 38.95, 26.48, 38.55, 26.2, 38.1, 26.2,
      37.72, 27.08, 37.3, 27.15, 36.95, 27.42, 36.65, 27.4, 36.62, 27.75, 36.55, 27.95, 36.45, 28.3,
      35.85, 28.3, 35.0, 27.5, 34.7, 26.3, 34.7, 24.0, 35.3, 23.0, 36.2, 21.5, 37.5, 20.5, 38.3, 20.1,
      39.3, 19.6, 39.8, 19.4, 39.86, 19.8, 39.78, 19.96, 39.64, 20.02, 39.65, 20.25, 39.92, 20.4,
      40.1, 20.68, 40.6, 20.98, 40.86, 20.98, 40.93, 21.5, 41.13, 22.53, 41.2, 22.75])],
    ['Europe/Istanbul', box(35.8, 25.6, 42.2, 41.5)],
    ['Europe/Minsk', poly(PL_BY, [53.93, 23.95, 53.97, 24.6, 54.1, 25.05, 54.25, 25.55, 54.5, 25.75,
      54.8, 25.8, 55.05, 26.45, 55.3, 26.7, 55.68, 26.63, 56.0, 27.6, 56.17, 28.17, 55.8, 30.9, 55.3, 30.95,
      54.6, 31.3, 53.95, 31.8, 53.5, 32.5, 53.1, 32.75], rev(BY_UA))],
    ['Europe/Warsaw', poly([53.92, 14.2, 53.4, 14.4, 52.5, 14.6, 51.8, 14.65, 51.0, 14.95, 50.87, 14.82,
      50.8, 15.0, 50.6, 16.3, 50.15, 16.6, 50.35, 17.0, 50.0, 18.0, 49.5, 18.85, 49.4, 19.5, 49.2, 20.3,
      49.4, 21.0], rev(PL_UA), PL_BY, [54.17, 23.45, 54.3, 23.25, 54.4, 23.03, 54.36, 22.79, 54.36, 22.0,
      54.36, 21.0, 54.33, 20.6, 54.42, 19.85, 54.37, 19.6, 54.55, 19.3, 54.9, 18.4, 54.9, 16.0, 54.45, 14.2])],
    ['Europe/Budapest', poly([48.01, 17.16, 47.75, 17.8, 47.76, 18.7, 47.83, 18.85, 48.07, 19.28,
      48.15, 19.65, 48.23, 20.15, 48.3, 20.4, 48.5, 20.55, 48.55, 20.9, 48.52, 21.2, 48.58, 21.45,
      48.4, 21.68, 48.33, 21.73, 48.33, 21.85, 48.37, 22.0], HU_UA, rev(HU_RO), [46.17, 20.0, 46.17, 19.55,
      45.92, 18.95, 45.92, 18.8, 45.76, 18.4, 45.8, 17.6, 45.95, 17.45, 46.22, 17.1, 46.42, 16.7,
      46.48, 16.55, 46.59, 16.45, 46.87, 16.11, 46.97, 16.26, 47.4, 16.48, 47.68, 16.42, 47.73, 16.66,
      47.68, 16.92, 47.77, 17.07, 47.92, 17.1])],
    ['Europe/Kaliningrad', box(54.3, 19.4, 55.35, 22.95)],
    ['Europe/Vilnius', box(53.89, 20.95, 56.45, 26.85)],
    ['Europe/Riga', box(55.67, 20.9, 58.09, 28.25)],
    ['Europe/Tallinn', box(57.5, 21.7, 59.7, 28.25)],
    ['Europe/Moscow', box(43.0, 27.5, 60.0, 45.0)],
  ];

  // The CET block: all zones share one offset, so the nearest city picks the name.
  const CET_ANCHORS = [
    ['Europe/Bratislava', [48.15, 17.11, 48.31, 18.09, 48.74, 19.15, 49.22, 18.74, 48.72, 21.26, 49.06, 20.3,
      47.76, 18.13]],
    ['Europe/Prague', [50.08, 14.43, 49.2, 16.61, 49.82, 18.26, 49.75, 13.38, 50.77, 15.06, 48.97, 14.47,
      50.21, 15.83]],
    ['Europe/Vienna', [48.21, 16.37, 47.07, 15.44, 48.31, 14.29, 47.81, 13.04, 47.27, 11.39, 46.62, 14.31,
      47.5, 9.75, 47.85, 16.52]],
    ['Europe/Ljubljana', [46.06, 14.51, 46.55, 15.65, 45.55, 13.73, 45.8, 15.17]],
    ['Europe/Zagreb', [45.81, 15.98, 45.33, 14.44, 43.51, 16.44, 45.55, 18.69, 44.12, 15.23, 42.65, 18.09,
      44.87, 13.85, 46.31, 16.34, 45.16, 18.02]],
    ['Europe/Sarajevo', [43.86, 18.41, 44.77, 17.19, 43.34, 17.81, 44.54, 18.68, 44.82, 15.87]],
    ['Europe/Belgrade', [44.79, 20.45, 45.25, 19.84, 46.1, 19.67, 43.32, 21.9, 44.01, 20.91, 45.38, 20.39,
      45.77, 19.11, 45.12, 21.3, 43.9, 22.28, 42.66, 21.17]],
    ['Europe/Podgorica', [42.44, 19.26, 42.77, 18.94, 43.36, 19.36]],
    ['Europe/Skopje', [42.0, 21.43, 41.03, 21.33, 41.44, 22.64, 42.13, 21.71]],
    ['Europe/Tirane', [41.33, 19.82, 42.07, 19.51, 40.62, 20.78, 40.47, 19.49, 40.08, 20.14]],
    ['Europe/Warsaw', [51.11, 17.03, 50.06, 19.94, 53.43, 14.55, 51.94, 15.51, 50.26, 19.02]],
    ['Europe/Berlin', [52.52, 13.4, 53.55, 9.99, 48.14, 11.58, 50.94, 6.96, 50.11, 8.68, 48.78, 9.18,
      51.05, 13.74, 51.34, 12.37, 52.37, 9.74, 49.45, 11.08, 54.32, 10.14, 54.09, 12.1, 47.99, 7.84,
      48.57, 13.43]],
    ['Europe/Zurich', [47.38, 8.54, 46.95, 7.45, 46.2, 6.14, 46.0, 8.95, 46.85, 9.53, 47.56, 7.59]],
    ['Europe/Rome', [41.9, 12.5, 45.46, 9.19, 45.07, 7.69, 45.44, 12.32, 46.5, 11.35, 45.65, 13.78,
      44.49, 11.34, 43.77, 11.26, 40.85, 14.27, 41.12, 16.87, 40.35, 18.17, 38.11, 15.65, 38.12, 13.36,
      37.5, 15.09, 39.22, 9.12, 40.73, 8.56, 45.74, 7.32, 46.06, 13.24, 44.41, 8.93, 42.46, 14.21]],
    ['Europe/Paris', [48.58, 7.75, 47.75, 7.34, 43.7, 7.27, 45.9, 6.13, 49.12, 6.18, 41.93, 8.74, 42.7, 9.45]],
    ['Europe/Luxembourg', [49.61, 6.13]],
    ['Europe/Amsterdam', [52.22, 6.89, 53.22, 6.57, 51.98, 5.91]],
    ['Europe/Brussels', [50.63, 6.03]],
    ['Europe/Copenhagen', [54.91, 9.79, 55.1, 14.7]],
  ];

  /** Ray casting on a flat [lat, lon, …] ring. */
  function inPolygon(ring, lat, lon) {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const yi = ring[i];
      const xi = ring[i + 1];
      const yj = ring[j];
      const xj = ring[j + 1];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // The CET block's extent; North Africa (Tunisia: UTC+1 without DST) is cut out.
  const inCetBlock = (lat, lon) =>
    lat >= 36.4 && lat <= 55.2 && lon >= 5.9 && lon <= 24.2 && !(lat < 38.5 && lon < 11.8);

  function nearestCetZone(lat, lon) {
    const k = Math.cos(lat * DEG);
    let best = null;
    let bestD = Infinity;
    for (const [zone, pts] of CET_ANCHORS) {
      for (let i = 0; i < pts.length; i += 2) {
        const dy = pts[i] - lat;
        const dx = (pts[i + 1] - lon) * k;
        const d = dx * dx + dy * dy;
        if (d < bestD) {
          bestD = d;
          best = zone;
        }
      }
    }
    return best;
  }

  T3.tz = {
    /** IANA zone for a coordinate; the browser's zone where the table has no answer. */
    guess(lat, lon) {
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return browserZone();
      for (const [zone, ring] of ZONE_REGIONS) {
        if (inPolygon(ring, lat, lon)) return validZone(zone) || browserZone();
      }
      if (inCetBlock(lat, lon)) return validZone(nearestCetZone(lat, lon)) || browserZone();
      return browserZone();
    },
    /** The zone name this browser accepts (or its known alias), else null. */
    valid: validZone,
  };

  // ---------------------------------------------------------------- formatting
  const NBSP = ' ';
  const NONE = '–';

  // Intl 'always' grouping (ES2023) gives '1 234'; older engines treat the string
  // as plain truthy grouping (min. 2 digits → '1234'), so we regroup by hand there.
  const GROUP_ALWAYS = (() => {
    try {
      return /\d\D\d/.test(new Intl.NumberFormat('hu-HU', { useGrouping: 'always' }).format(1234));
    } catch (e) {
      return false;
    }
  })();
  const numFormatters = new Map();

  function numFormatter(d) {
    let f = numFormatters.get(d);
    if (!f) {
      f = new Intl.NumberFormat('hu-HU', {
        minimumFractionDigits: d,
        maximumFractionDigits: d,
        useGrouping: GROUP_ALWAYS ? 'always' : false,
      });
      numFormatters.set(d, f);
    }
    return f;
  }

  function num(x, d) {
    if (x == null || !Number.isFinite(x)) return NONE;
    d = clamp(Math.round(d) || 0, 0, 6);
    if (Math.abs(x) < 0.5 * Math.pow(10, -d)) x = 0; // avoid '-0' / '-0,0'
    const s = numFormatter(d).format(x);
    if (GROUP_ALWAYS) return s.replace(/[   ]/g, NBSP);
    return s.replace(/\d+/, (int) => int.replace(/\B(?=(\d{3})+$)/g, NBSP));
  }

  const pad2 = (n) => (n < 10 ? '0' : '') + n;

  const DATE_OPTS = {
    clock: { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
    date: { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' },
    dateShort: { year: 'numeric', month: '2-digit', day: '2-digit' },
  };
  const dateFormatters = new Map();

  function dateFormatter(kind, tz) {
    const zone = validZone(tz) || browserZone();
    const key = kind + '|' + zone;
    let f = dateFormatters.get(key);
    if (!f) {
      f = new Intl.DateTimeFormat('hu-HU', Object.assign({ timeZone: zone }, DATE_OPTS[kind]));
      dateFormatters.set(key, f);
    }
    return f;
  }

  const formatDate = (kind, epochMs, tz) =>
    epochMs == null || !Number.isFinite(epochMs) ? NONE : dateFormatter(kind, tz).format(epochMs);

  T3.fmt = {
    /** '12,4 km'; default decimals: 2 below 10 km, else 1. */
    km(m, decimals) {
      if (m == null || !Number.isFinite(m)) return NONE;
      const d = decimals == null ? (Math.abs(m) < 10000 ? 2 : 1) : decimals;
      return num(m / 1000, d) + ' km';
    },
    /** '1 234 m' (rounded to whole metres). */
    m(m) {
      return m == null || !Number.isFinite(m) ? NONE : num(m, 0) + ' m';
    },
    /** '6,2 km/h'; below 0.28 m/s (≈1 km/h) it is standing still: '0 km/h'. */
    speed(ms) {
      if (ms == null || !Number.isFinite(ms)) return NONE;
      return ms < 0.28 ? '0 km/h' : num(ms * 3.6, 1) + ' km/h';
    },
    /** '3 ó 05 p' | '45 p' | '40 mp'. */
    dur(s) {
      if (s == null || !Number.isFinite(s)) return NONE;
      const sec = Math.max(0, Math.round(s));
      if (sec < 60) return sec + ' mp';
      const min = Math.round(sec / 60);
      if (min < 60) return min + ' p';
      return Math.floor(min / 60) + ' ó ' + pad2(min % 60) + ' p';
    },
    /** '3:05:12' | '5:12' (truncated to whole seconds). */
    durShort(s) {
      if (s == null || !Number.isFinite(s)) return NONE;
      const t = Math.max(0, Math.floor(s));
      const h = Math.floor(t / 3600);
      const m = Math.floor((t % 3600) / 60);
      const sec = t % 60;
      return h > 0 ? h + ':' + pad2(m) + ':' + pad2(sec) : m + ':' + pad2(sec);
    },
    /** '10:35' (24 h) in the given IANA zone. */
    clock: (epochMs, tz) => formatDate('clock', epochMs, tz),
    /** '2025. szeptember 28., vasárnap'. */
    date: (epochMs, tz) => formatDate('date', epochMs, tz),
    /** '2025. 09. 28.'. */
    dateShort: (epochMs, tz) => formatDate('dateShort', epochMs, tz),
    /** hu-HU number with exactly `d` decimals (default 0). */
    num: (x, d) => num(x, d),
  };

  // ---------------------------------------------------------------- storage
  // localStorage access itself can throw (blocked cookies, some file:// setups).
  const STORE_PREFIX = 't3:';
  T3.store = {
    get(key, fallback) {
      try {
        const raw = window.localStorage.getItem(STORE_PREFIX + key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch (e) {
        return fallback;
      }
    },
    /** Returns false when the value could not be stored; undefined removes the key. */
    set(key, value) {
      try {
        if (value === undefined) window.localStorage.removeItem(STORE_PREFIX + key);
        else window.localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value));
        return true;
      } catch (e) {
        return false;
      }
    },
  };

  // ---------------------------------------------------------------- script loader
  const scriptPromises = new Map();
  T3.loadScript = function loadScript(src) {
    let p = scriptPromises.get(src);
    if (p) return p;
    p = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = true;
      el.onload = () => resolve();
      el.onerror = () => {
        scriptPromises.delete(src); // allow a retry once the connection is back
        if (el.parentNode) el.parentNode.removeChild(el);
        reject(new T3.UserError('Nem sikerült betölteni egy szükséges részt. Van internet?'));
      };
      document.head.appendChild(el);
    });
    scriptPromises.set(src, p);
    return p;
  };

  // ---------------------------------------------------------------- event bus
  const listeners = new Map();
  T3.bus = {
    on(evt, fn) {
      let set = listeners.get(evt);
      if (!set) listeners.set(evt, (set = new Set()));
      set.add(fn);
      return () => T3.bus.off(evt, fn);
    },
    off(evt, fn) {
      const set = listeners.get(evt);
      if (!set) return;
      set.delete(fn);
      if (!set.size) listeners.delete(evt);
    },
    emit(evt, data) {
      const set = listeners.get(evt);
      if (!set) return;
      for (const fn of Array.from(set)) {
        try {
          fn(data);
        } catch (err) {
          // Keep notifying the others; surface the error to the global handler.
          setTimeout(() => {
            throw err;
          }, 0);
        }
      }
    },
  };

  // ---------------------------------------------------------------- constants
  T3.COLORS = deepFreeze([
    { id: 'orange', name: 'Narancs', hex: '#ff5a1f' },
    { id: 'yellow', name: 'Sárga', hex: '#ffd400' },
    { id: 'red', name: 'Piros', hex: '#e8202a' },
    { id: 'teal', name: 'Türkiz', hex: '#14c4b8' },
    { id: 'white', name: 'Fehér', hex: '#ffffff' },
  ]);

  T3.ICONS = deepFreeze([
    { id: 'dot', name: 'Pont', glyph: null },
    { id: 'horse', name: 'Ló', glyph: '🐎' },
    { id: 'hike', name: 'Gyalog', glyph: '🥾' },
    { id: 'bike', name: 'Bicikli', glyph: '🚲' },
  ]);

  T3.FORMATS = deepFreeze([
    { id: '9:16', name: 'Történet / Reels / TikTok', w: 1080, h: 1920 },
    { id: '4:5', name: 'Bejegyzés (Insta, Facebook)', w: 1080, h: 1350 },
    { id: '16:9', name: 'YouTube / tévé', w: 1920, h: 1080 },
    { id: '1:1', name: 'Négyzet', w: 1080, h: 1080 },
  ]);

  T3.DURATIONS = deepFreeze([
    { id: 20, name: 'Rövid', sec: 20 },
    { id: 40, name: 'Normál', sec: 40 },
    { id: 75, name: 'Hosszú', sec: 75 },
  ]);

  T3.DEFAULT_SETTINGS = deepFreeze({
    format: '16:9', // the UI picks '9:16' on phones at first run
    duration: 40,
    fps: 30,
    scale: 1, // 2 = 4K-ish (advanced)
    color: 'orange',
    icon: 'dot', // a plain dot by default; the emoji badge only if picked
    camera: 'film', // 'film' | 'bird' | 'orbit'
    imagery: 'sat', // 'sat' | 'topo'
    labels: false,
    exaggeration: 1.3,
    camZoom: 0, // follow-camera distance in zoom levels: + closer, − farther (UI slider "Milyen közelről kövesse")
    compressStops: true,
    highlights: true,
    showAhead: true,
    show: {
      title: true, clock: true, elapsed: true, dist: true, speed: true,
      ele: true, stops: true, place: true, profile: true, summary: true,
    },
    tz: null, // null = auto from the track
  });

  // ---------------------------------------------------------------- imagery provider
  // Satellite imagery: Esri World Imagery with an ArcGIS Location Platform key (js/config.js), else the
  // free EOxCloudless 2016 layer. The keyless Esri service is never used (not allowed in a public app).
  // T3.imagery.fallback() switches a running page to EOX when the key stops working (expired / quota).
  const CFG = (typeof window !== 'undefined' && window.T3_CONFIG) || {};
  const ESRI_KEY = typeof CFG.esriKey === 'string' ? CFG.esriKey.trim() : '';
  const DEM_CREDIT = 'Domborzat: Mapzen, USGS, EU-DEM (Copernicus)';
  const PROVIDERS = {
    esri: {
      sat: { tiles: ['https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token=' + encodeURIComponent(ESRI_KEY)], tileSize: 256, maxzoom: 19 },
      labels: { tiles: ['https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1/arcgis/imagery/labels/static/tile/{z}/{y}/{x}?token=' + encodeURIComponent(ESRI_KEY)], tileSize: 512, maxzoom: 19 },
      credit: 'Műholdkép: Powered by Esri · Esri, Vantor, Earthstar Geographics, GIS User Community',
      labelsCredit: ' · Feliratok: Esri, TomTom, Garmin, FAO, NOAA, USGS, © OpenStreetMap',
    },
    eox: {
      sat: { tiles: ['https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg'], tileSize: 256, maxzoom: 14 },
      labels: null,
      credit: 'Műholdkép: EOxCloudless 2016, EOX IT Services GmbH (módosított Copernicus Sentinel-adatok, 2016)',
      labelsCredit: '',
    },
  };
  T3.ATTRIBUTION = { sat: '', topo: 'Térkép: © OpenStreetMap-közreműködők, SRTM · Stílus: © OpenTopoMap (CC-BY-SA) · ' + DEM_CREDIT, labels: '' };
  T3.imagery = {
    provider: ESRI_KEY ? 'esri' : 'eox',
    get spec() { return PROVIDERS[this.provider]; },
    /** True when the place-name overlay exists for the current provider. */
    get hasLabels() { return !!PROVIDERS[this.provider].labels; },
    /** Switch to the free layer (idempotent); listeners on T3.bus 'imagery' rebuild their sources. */
    fallback() {
      if (this.provider === 'eox') return;
      this.provider = 'eox';
      syncCredits();
      if (T3.bus) T3.bus.emit('imagery', this.provider);
    },
  };
  function syncCredits() {
    const p = PROVIDERS[T3.imagery.provider];
    T3.ATTRIBUTION.sat = p.credit + ' · ' + DEM_CREDIT;
    T3.ATTRIBUTION.labels = p.labelsCredit;
  }
  syncCredits();

  // ---------------------------------------------------------------- settings
  const SETTING_ENUMS = {
    format: T3.FORMATS.map((f) => f.id),
    fps: [30, 60],
    scale: [1, 2],
    color: T3.COLORS.map((c) => c.id),
    icon: T3.ICONS.map((i) => i.id),
    camera: ['film', 'bird', 'orbit'],
    imagery: ['sat', 'topo'],
  };
  const SETTING_BOOLS = ['labels', 'compressStops', 'highlights', 'showAhead'];
  // Same bounds as the UI sliders (index.html #durRange, #exRange, #camZoomRange).
  const SETTING_RANGES = deepFreeze({ duration: [10, 180], exaggeration: [1, 2.5], camZoom: [-2, 1.5] });

  T3.settings = {
    RANGES: SETTING_RANGES,
    /**
     * Returns a fresh, mutable settings object: defaults overlaid with the valid
     * parts of `saved` (e.g. from T3.store). Unknown keys and invalid values are
     * dropped, numbers are clamped to RANGES, duration is whole seconds.
     */
    merge(saved) {
      const D = T3.DEFAULT_SETTINGS;
      const out = Object.assign({}, D, { show: Object.assign({}, D.show) });
      if (!isPlainObject(saved)) return out;
      for (const key of Object.keys(SETTING_ENUMS)) {
        if (SETTING_ENUMS[key].includes(saved[key])) out[key] = saved[key];
      }
      for (const key of SETTING_BOOLS) {
        if (typeof saved[key] === 'boolean') out[key] = saved[key];
      }
      for (const key of Object.keys(SETTING_RANGES)) {
        const v = saved[key];
        if (typeof v === 'number' && Number.isFinite(v)) out[key] = clamp(v, SETTING_RANGES[key][0], SETTING_RANGES[key][1]);
      }
      out.duration = Math.round(out.duration);
      if (isPlainObject(saved.show)) {
        for (const key of Object.keys(out.show)) {
          if (typeof saved.show[key] === 'boolean') out.show[key] = saved.show[key];
        }
      }
      if (typeof saved.tz === 'string') out.tz = validZone(saved.tz);
      return out;
    },
  };
})();
