// js/parse.js — Túra 3D v2: GPX / KML / KMZ / TCX bytes → RawFile (no cleaning; see track.js).
//
// Contract notes:
// - The XML parser is `T3._domParser || new DOMParser()` so tests can inject one. Only standard DOM
//   calls are used: documentElement, localName, getElementsByTagNameNS('*', …), getElementsByTagName,
//   firstElementChild/nextElementSibling, textContent, getAttribute.
// - Encoding: BOM first (UTF-8/UTF-16), then the XML prolog's encoding label; a UTF-16 label on a file
//   whose prolog is readable as ASCII is a mislabel and is decoded as UTF-8. Unknown labels → UTF-8.
// - A KML using the gx: prefix without declaring it (hand-edited files) is retried with the declaration.
// - KMZ (any zip): doc.kml at the root, else any doc.kml, else the first .kml, else the first .gpx/.tcx.
// - Times: ISO 8601 parsed by hand. Zone-less date-times are read as UTC and add one warning;
//   date-only values are UTC midnight (track.js then treats such tracks as untimed, no warning).
// - Unnamed tracks get 'Útvonal N' (N = 1-based track number in the file); unnamed waypoints ''.
// - TCX: consecutive <Track>s (one per <Lap>) less than 60 s apart join into one segment.
// - Waypoint `desc` is plain text (HTML tags of KML balloons stripped); never render it as HTML.
// - GPX track colour: a hex `color` element inside the track's <extensions> (Guru Maps, OsmAnd, …).
(function () {
  'use strict';
  const T3 = (globalThis.T3 = globalThis.T3 || {});

  const MSG_UNKNOWN = 'Ezt a fájltípust nem ismerem. GPX, KML vagy KMZ fájlt válassz.';
  const MSG_CORRUPT = 'A fájl sérültnek tűnik. Próbáld újra kimenteni.';
  const MSG_ONLY_POINTS = 'Ebben a fájlban nincs útvonal, csak pontok. Biztos a túrát mentetted ki, nem a kedvenc helyeket?';
  const MSG_EMPTY = 'Ebben a fájlban nem találtam útvonalat.';
  const MSG_KMZ_EMPTY = 'A KMZ-fájlban nem találtam útvonalat.';
  const WARN_NO_TZ = 'A fájlban az időpontok időzóna nélkül szerepelnek, ezért az órák elcsúszhatnak. ' +
    'Az időzónát a Haladó részben tudod átállítani.';
  const GX_NS = 'http://www.google.com/kml/ext/2.2';

  // ---------- bytes → text ----------

  function decodeText(bytes) {
    const b0 = bytes[0], b1 = bytes[1];
    if (b0 === 0xef && b1 === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes);
    if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0x3c && b1 === 0x00)) return new TextDecoder('utf-16le').decode(bytes);
    if ((b0 === 0xfe && b1 === 0xff) || (b0 === 0x00 && b1 === 0x3c)) return new TextDecoder('utf-16be').decode(bytes);
    let head = '';
    for (let i = 0; i < Math.min(bytes.length, 300); i++) head += String.fromCharCode(bytes[i]);
    const m = /^\s*<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9._:-]+)["']/.exec(head);
    let label = m ? m[1] : 'utf-8';
    if (/^utf-?16/i.test(label)) label = 'utf-8';
    try {
      return new TextDecoder(label).decode(bytes);
    } catch (e) {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }

  const isZip = (b) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

  async function unzipTrackFile(bytes) {
    if (!globalThis.JSZip) await T3.loadScript('vendor/jszip.min.js');
    let zip;
    try {
      zip = await globalThis.JSZip.loadAsync(bytes);
    } catch (e) {
      throw new T3.UserError(MSG_CORRUPT);
    }
    const files = Object.values(zip.files).filter((f) => !f.dir && !/(^|\/)__MACOSX\//.test(f.name));
    const pick = files.find((f) => /^doc\.kml$/i.test(f.name)) ||
      files.find((f) => /(^|\/)doc\.kml$/i.test(f.name)) ||
      files.find((f) => /\.kml$/i.test(f.name)) ||
      files.find((f) => /\.(gpx|tcx)$/i.test(f.name));
    if (!pick) throw new T3.UserError(MSG_KMZ_EMPTY);
    try {
      return await pick.async('uint8array');
    } catch (e) {
      throw new T3.UserError(MSG_CORRUPT);
    }
  }

  // ---------- XML helpers ----------

  const isBroken = (doc) => !doc || !doc.documentElement || doc.getElementsByTagName('parsererror').length > 0;

  function parseXml(text) {
    const parser = T3._domParser || new DOMParser();
    let doc = parser.parseFromString(text, 'application/xml');
    if (isBroken(doc) && /<gx:/.test(text) && !/xmlns:gx\s*=/.test(text)) {
      const fixed = text.replace(/<((?:\w+:)?kml)(?=[\s>])/, '<$1 xmlns:gx="' + GX_NS + '"');
      doc = parser.parseFromString(fixed, 'application/xml');
    }
    if (isBroken(doc)) throw new T3.UserError(MSG_CORRUPT);
    return doc;
  }

  const all = (el, name) => el.getElementsByTagNameNS('*', name);

  function child(el, name) {
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) if (c.localName === name) return c;
    return null;
  }

  function childText(el, name) {
    const c = el && child(el, name);
    return c ? c.textContent.trim() : '';
  }

  const num = (s) => (s === null || s === undefined || String(s).trim() === '' ? NaN : Number(s));

  const plainText = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

  // ---------- times ----------

  const ISO_TIME = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

  function parseTime(s, ctx) {
    if (!s) return NaN;
    const m = ISO_TIME.exec(s);
    if (!m) {
      const v = Date.parse(s);
      return Number.isFinite(v) ? v : NaN;
    }
    const [, Y, Mo, D, h, mi, se, frac, zone] = m;
    let ms = Date.UTC(+Y, Mo ? +Mo - 1 : 0, D ? +D : 1, h ? +h : 0, mi ? +mi : 0, se ? +se : 0,
      frac ? Math.round(parseFloat(frac) * 1000) : 0);
    if (zone && zone.toUpperCase() !== 'Z') {
      const sign = zone[0] === '-' ? -1 : 1;
      const digits = zone.slice(1).replace(':', '');
      ms -= sign * ((+digits.slice(0, 2)) * 60 + (+(digits.slice(2, 4) || 0))) * 60000;
    } else if (!zone && h) {
      ctx.zoneless = true;
    }
    return ms;
  }

  // ---------- KML ----------

  // KML colours are aabbggrr.
  function kmlColor(s) {
    const x = (s || '').trim();
    return /^[0-9a-f]{8}$/i.test(x) ? ('#' + x.slice(6, 8) + x.slice(4, 6) + x.slice(2, 4)).toLowerCase() : null;
  }

  const urlId = (s) => (s || '').trim().replace(/^[^#]*#/, '');

  function lineColorOf(styleEl) {
    const ls = styleEl && child(styleEl, 'LineStyle');
    return ls ? kmlColor(childText(ls, 'color')) : null;
  }

  function kmlStyles(doc) {
    const colors = new Map(), maps = new Map();
    for (const s of all(doc, 'Style')) {
      const id = s.getAttribute('id');
      const c = lineColorOf(s);
      if (id && c) colors.set(id, c);
    }
    for (const sm of all(doc, 'StyleMap')) {
      const id = sm.getAttribute('id');
      if (!id) continue;
      for (const p of all(sm, 'Pair')) {
        if (childText(p, 'key') !== 'normal') continue;
        const inline = child(p, 'Style');
        if (inline && lineColorOf(inline)) colors.set(id, lineColorOf(inline));
        else maps.set(id, urlId(childText(p, 'styleUrl')));
      }
    }
    return (url) => {
      const id = urlId(url);
      return colors.get(id) || colors.get(maps.get(id)) || null;
    };
  }

  function coordinatesSegment(text) {
    const seg = [];
    const tuples = text.trim().replace(/\s*,\s*/g, ',').split(/\s+/);
    for (const tup of tuples) {
      const c = tup.split(',');
      const lon = num(c[0]), lat = num(c[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      seg.push({ lon, lat, ele: c.length > 2 ? num(c[2]) : NaN, t: NaN });
    }
    return seg;
  }

  function gxTrackSegment(tr, ctx) {
    const whens = [], coords = [];
    for (let c = tr.firstElementChild; c; c = c.nextElementSibling) {
      if (c.localName === 'when') whens.push(c.textContent.trim());
      else if (c.localName === 'coord') coords.push(c.textContent);
    }
    const seg = [];
    for (let i = 0; i < coords.length; i++) {
      const c = coords[i].trim().split(/[\s,]+/);
      const lon = num(c[0]), lat = num(c[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      seg.push({ lon, lat, ele: c.length > 2 ? num(c[2]) : NaN, t: i < whens.length ? parseTime(whens[i], ctx) : NaN });
    }
    return seg;
  }

  function parseKml(doc, ctx) {
    const colorOf = kmlStyles(doc);
    const container = all(doc, 'Document')[0] || all(doc, 'Folder')[0];
    const out = { name: childText(container, 'name'), tracks: [], wpts: [] };
    for (const pm of all(doc, 'Placemark')) {
      const name = childText(pm, 'name');
      const gxTracks = all(pm, 'Track');
      const lines = all(pm, 'LineString');
      let segments = [];
      if (gxTracks.length) {
        for (const tr of gxTracks) segments.push(gxTrackSegment(tr, ctx));
      } else if (lines.length) {
        for (const ls of lines) segments.push(coordinatesSegment(childText(ls, 'coordinates')));
      } else {
        const pt = all(pm, 'Point')[0];
        const seg = pt ? coordinatesSegment(childText(pt, 'coordinates')) : [];
        if (seg.length) {
          const w = { name: name, lon: seg[0].lon, lat: seg[0].lat };
          const desc = plainText(childText(pm, 'description'));
          if (desc) w.desc = desc;
          out.wpts.push(w);
        }
        continue;
      }
      segments = segments.filter((s) => s.length);
      if (!segments.length) continue;
      const color = lineColorOf(child(pm, 'Style')) || colorOf(childText(pm, 'styleUrl'));
      out.tracks.push({ name, color, segments });
    }
    return out;
  }

  // ---------- GPX ----------

  function gpxPoint(el, ctx) {
    const lon = num(el.getAttribute('lon')), lat = num(el.getAttribute('lat'));
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
    return { lon, lat, ele: num(childText(el, 'ele')), t: parseTime(childText(el, 'time'), ctx) };
  }

  function gpxSegment(parent, tag, ctx) {
    const seg = [];
    for (const el of all(parent, tag)) {
      const p = gpxPoint(el, ctx);
      if (p) seg.push(p);
    }
    return seg;
  }

  function gpxColor(trk) {
    const ext = child(trk, 'extensions');
    if (!ext) return null;
    for (const c of all(ext, 'color')) {
      const m = /^#?([0-9a-f]{6})$/i.exec(c.textContent.trim());
      if (m) return '#' + m[1].toLowerCase();
    }
    return null;
  }

  function parseGpx(doc, ctx) {
    const root = doc.documentElement;
    const out = { name: childText(child(root, 'metadata'), 'name') || childText(root, 'name'), tracks: [], wpts: [] };
    for (const trk of all(doc, 'trk')) {
      const segs = [];
      for (let c = trk.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === 'trkseg') segs.push(gpxSegment(c, 'trkpt', ctx));
      }
      if (!segs.length) segs.push(gpxSegment(trk, 'trkpt', ctx));
      const segments = segs.filter((s) => s.length);
      if (segments.length) out.tracks.push({ name: childText(trk, 'name'), color: gpxColor(trk), segments });
    }
    for (const rte of all(doc, 'rte')) {
      const seg = gpxSegment(rte, 'rtept', ctx);
      if (seg.length) out.tracks.push({ name: childText(rte, 'name'), color: gpxColor(rte), segments: [seg] });
    }
    for (const el of all(doc, 'wpt')) {
      const p = gpxPoint(el, ctx);
      if (!p) continue;
      const w = { name: childText(el, 'name'), lon: p.lon, lat: p.lat };
      const desc = plainText(childText(el, 'desc') || childText(el, 'cmt'));
      if (desc) w.desc = desc;
      out.wpts.push(w);
    }
    return out;
  }

  // ---------- TCX ----------

  function tcxPosition(el) {
    const pos = child(el, 'Position');
    if (!pos) return null;
    const lat = num(childText(pos, 'LatitudeDegrees')), lon = num(childText(pos, 'LongitudeDegrees'));
    return Number.isFinite(lat) && Number.isFinite(lon) ? { lon, lat } : null;
  }

  const TCX_JOIN_GAP_MS = 60000;

  function tcxSegments(parent, ctx) {
    const segments = [];
    for (const tr of all(parent, 'Track')) {
      const seg = [];
      for (const tp of all(tr, 'Trackpoint')) {
        const p = tcxPosition(tp);
        if (p) seg.push({ lon: p.lon, lat: p.lat, ele: num(childText(tp, 'AltitudeMeters')), t: parseTime(childText(tp, 'Time'), ctx) });
      }
      if (!seg.length) continue;
      // Garmin writes one <Track> per <Lap>: a short time gap (< 60 s) is a lap boundary, not a pause.
      const prev = segments[segments.length - 1];
      const gap = prev ? seg[0].t - prev[prev.length - 1].t : NaN;
      if (gap >= 0 && gap < TCX_JOIN_GAP_MS) for (const p of seg) prev.push(p);
      else segments.push(seg);
    }
    return segments;
  }

  function parseTcx(doc, ctx) {
    const out = { name: '', tracks: [], wpts: [] };
    for (const act of all(doc, 'Activity')) {
      const segments = tcxSegments(act, ctx);
      if (segments.length) out.tracks.push({ name: childText(act, 'Notes'), color: null, segments });
    }
    for (const course of all(doc, 'Course')) {
      const segments = tcxSegments(course, ctx);
      if (segments.length) out.tracks.push({ name: childText(course, 'Name'), color: null, segments });
      for (const cp of all(course, 'CoursePoint')) {
        const p = tcxPosition(cp);
        if (p) out.wpts.push({ name: childText(cp, 'Name'), lon: p.lon, lat: p.lat });
      }
    }
    return out;
  }

  // ---------- entry point ----------

  const PARSERS = { gpx: parseGpx, kml: parseKml, TrainingCenterDatabase: parseTcx };

  T3.parse = async function parse(fileName, bytes) {
    let data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    if (data.length >= 4 && isZip(data)) data = await unzipTrackFile(data);
    const text = decodeText(data).replace(/^[\s﻿]+/, '');
    if (text[0] !== '<') throw new T3.UserError(MSG_UNKNOWN);
    const doc = parseXml(text);
    const parser = PARSERS[doc.documentElement.localName];
    if (!parser) throw new T3.UserError(MSG_UNKNOWN);

    const ctx = { zoneless: false };
    const r = parser(doc, ctx);
    if (!r.tracks.length) throw new T3.UserError(r.wpts.length ? MSG_ONLY_POINTS : MSG_EMPTY);
    r.tracks.forEach((tr, i) => { if (!tr.name) tr.name = 'Útvonal ' + (i + 1); });

    const base = String(fileName || '').split(/[\\/]/).pop().replace(/\.[^.]*$/, '').trim();
    return {
      name: r.name || base || r.tracks[0].name,
      tracks: r.tracks,
      wpts: r.wpts,
      warnings: ctx.zoneless ? [WARN_NO_TZ] : [],
    };
  };
})();
