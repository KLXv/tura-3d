// js/hud.js — canvas 2D overlay (title card, live stats, elevation profile, pop-ins,
// summary card, attribution, fade). Pure drawing: the same call renders the preview
// overlay and every exported video frame, so what the user sees is what gets encoded.
//
// Contract notes:
// - Layout is always in output pixels W×H with s = min(W,H)/1080. The caller may pre-scale
//   ctx (preview, or 2× export): the device scale is read from ctx.getTransform(), which
//   also corrects shadowBlur (canvas shadows ignore the transform). opts.previewScale is
//   therefore not needed and ignored.
// - Format: settings.format is used when its aspect matches W/H (±4 %); otherwise the
//   format is classified from the aspect ratio, so a mismatched id can never misplace HUD.
// - 4:5 and 1:1 use symmetric 64·s side margins (feed posts have no right-hand button
//   column); 9:16 keeps the 120·s right margin for the Reels/TikTok buttons.
// - Stats cells are shown for the non-null hud.live fields; the persistent title line
//   (track.name + short date) follows live.alpha and settings.show.title.
// - frame.hud.summary may carry optional `title` / `sub`; default: track.name and the long
//   date of track.t0 in settings.tz || track.tz.
// - drawProfile: progress01 and trim are relative to the given track's full distance.
//   Tracks without elevation get a slim progress bar instead of the area chart.
// - Extra helper T3.Hud.loadFonts() -> Promise<void>: loads every face the HUD uses
//   (latin + latin-ext), so the preview can redraw once real fonts are in.
(function () {
  'use strict';

  const T3 = (window.T3 = window.T3 || {});

  // ---------------------------------------------------------------------------
  // Look
  // ---------------------------------------------------------------------------
  const INK = '#f6f4ee';
  const MUTED = '#b5bbb0';
  const DARK_INK = '#0b0f0d';
  const PANEL = 'rgba(11,15,13,0.72)';
  const PANEL_EDGE = 'rgba(255,255,255,0.08)';
  const HAIRLINE = 'rgba(255,255,255,0.13)';
  const SHADOW = 'rgba(0,0,0,0.35)';
  const DEFAULT_ACCENT = '#ff5a1f';
  const NUM = "'Barlow Semi Condensed', 'Arial Narrow', sans-serif";
  const TXT = "Barlow, 'Helvetica Neue', Arial, sans-serif";
  const CAP = 0.7; // Barlow cap height in em: used to place text by its visible top

  const LIVE_KEYS = ['clock', 'elapsed', 'dist', 'speed', 'ele'];
  const LIVE_LABELS = {
    clock: 'PONTOS IDŐ',
    elapsed: 'ELTELT IDŐ',
    dist: 'TÁV',
    speed: 'SEBESSÉG',
    ele: 'MAGASSÁG',
  };

  // Per-format geometry at s = 1. Numbers are output pixels for the 1080-px short side.
  const FORMATS = {
    '16:9': {
      ratio: 16 / 9,
      margin: { top: 48, bottom: 48, left: 48, right: 48 },
      dock: { cols: 0, value: 34, label: 15, clock: 1.3, pad: 22, profile: 70, flat: 12, gap: 16, labelGap: 10, rowGap: 18 },
      corner: 22,
      pill: 24,
      title: { title: 52, sub: 26, stats: 30, pad: 40, maxW: 0.46, lines: 2, align: 'left' },
      summary: { title: 48, sub: 24, value: 60, label: 17, cols: 3, pad: 52, maxW: 1180, lines: 2 },
      attribution: 13,
    },
    '9:16': {
      ratio: 9 / 16,
      margin: { top: 230, bottom: 420, left: 64, right: 120 },
      dock: { cols: 3, value: 50, label: 17, clock: 1, pad: 26, profile: 76, flat: 14, gap: 18, labelGap: 12, rowGap: 22 },
      corner: 28,
      pill: 34,
      title: { title: 64, sub: 30, stats: 36, pad: 44, maxW: 1, lines: 3, align: 'center' },
      summary: { title: 58, sub: 28, value: 70, label: 20, cols: 2, pad: 52, maxW: 1, lines: 3 },
      attribution: 14,
    },
    '4:5': {
      ratio: 4 / 5,
      margin: { top: 80, bottom: 120, left: 64, right: 64 },
      dock: { cols: 3, value: 46, label: 16, clock: 1, pad: 24, profile: 68, flat: 14, gap: 16, labelGap: 10, rowGap: 20 },
      corner: 26,
      pill: 32,
      title: { title: 60, sub: 28, stats: 34, pad: 44, maxW: 1, lines: 3, align: 'center' },
      summary: { title: 54, sub: 26, value: 62, label: 18, cols: 2, pad: 52, maxW: 1, lines: 2 },
      attribution: 14,
    },
    '1:1': {
      ratio: 1,
      margin: { top: 80, bottom: 120, left: 64, right: 64 },
      dock: { cols: 0, value: 38, label: 14, clock: 1.15, pad: 22, profile: 56, flat: 12, gap: 14, labelGap: 9, rowGap: 16 },
      corner: 24,
      pill: 30,
      title: { title: 56, sub: 26, stats: 32, pad: 40, maxW: 1, lines: 2, align: 'center' },
      summary: { title: 48, sub: 24, value: 54, label: 16, cols: 3, pad: 44, maxW: 1, lines: 2 },
      attribution: 13,
    },
  };

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------
  const UNSCALED = new Set(['cols', 'clock', 'maxW', 'lines']); // style keys that are not pixel sizes
  const clamp01 = (x) => (x > 0 ? (x < 1 ? x : 1) : 0); // also maps NaN/undefined to 0

  /** Bounded string-keyed cache: cleared wholesale when it grows past `max`. */
  function boundedCache(max) {
    const map = new Map();
    return {
      get: (k) => map.get(k),
      set(k, v) {
        if (map.size >= max) map.clear();
        map.set(k, v);
        return v;
      },
    };
  }

  const fontCache = new Map();
  /** Cached CSS font string; px rounded to 0.5 to keep the cache small. */
  function font(weight, family, px) {
    const r = Math.round(px * 2) / 2;
    const key = weight + '|' + family + '|' + r;
    let f = fontCache.get(key);
    if (f === undefined) {
      f = weight + ' ' + r + 'px ' + family;
      fontCache.set(key, f);
    }
    return f;
  }

  const widthCache = boundedCache(1024);
  /** Width of `text` in the font currently set on ctx (cached per font + text). */
  function measure(ctx, text) {
    const key = ctx.font + '\n' + text;
    const w = widthCache.get(key);
    return w !== undefined ? w : widthCache.set(key, ctx.measureText(text).width);
  }

  const digitCache = new Map();
  /** Widest digit of the current font: the cell width for tabular (non-jittering) numbers. */
  function digitWidth(ctx) {
    let w = digitCache.get(ctx.font);
    if (w === undefined) {
      w = 0;
      for (let d = 0; d < 10; d++) w = Math.max(w, ctx.measureText(String(d)).width);
      digitCache.set(ctx.font, w);
    }
    return w;
  }

  /** Scale between output pixels and device pixels of ctx (1 for an unscaled export). */
  function deviceScale(ctx) {
    const m = ctx.getTransform();
    return Math.hypot(m.a, m.b) || 1;
  }

  const rgbaCache = new Map();
  function rgba(hex, a) {
    const key = hex + a;
    let c = rgbaCache.get(key);
    if (c === undefined) {
      const n = parseInt(hex.slice(1), 16);
      c = 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
      rgbaCache.set(key, c);
    }
    return c;
  }

  /** Accent hex from settings.color (a T3.COLORS id, or a '#rrggbb' string). */
  function accentOf(settings) {
    const id = settings && settings.color;
    if (typeof id === 'string' && /^#[0-9a-f]{6}$/i.test(id)) return id;
    const list = T3.COLORS || [];
    for (let i = 0; i < list.length; i++) if (list[i].id === id) return list[i].hex;
    return DEFAULT_ACCENT;
  }

  const inkCache = new Map();
  /** Text colour on an accent background: white when it reaches 3:1 (bold large text), else dark. */
  function inkOn(hex) {
    let ink = inkCache.get(hex);
    if (ink === undefined) {
      const n = parseInt(hex.slice(1), 16);
      const lin = (v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      };
      const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
      ink = 1.05 / (L + 0.05) >= 3 ? '#ffffff' : DARK_INK;
      inkCache.set(hex, ink);
    }
    return ink;
  }

  // ---------------------------------------------------------------------------
  // Text: ellipsis, balanced wrapping, number/unit rich runs
  // ---------------------------------------------------------------------------
  const fitCache = boundedCache(256);
  /** `text` shortened with an ellipsis so it fits maxW in the current font. */
  function fitText(ctx, text, maxW) {
    if (measure(ctx, text) <= maxW) return text;
    const key = ctx.font + '|' + Math.round(maxW) + '|' + text;
    const hit = fitCache.get(key);
    if (hit !== undefined) return hit;
    const chars = Array.from(text); // keep surrogate pairs intact
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (measure(ctx, trimEnd(chars.slice(0, mid).join('')) + '…') <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return fitCache.set(key, lo ? trimEnd(chars.slice(0, lo).join('')) + '…' : '…');
  }

  /** Drop trailing spaces and separators so an ellipsis never follows "–" or ",". */
  function trimEnd(s) {
    return s.replace(/[\s,;:·–—\-/]+$/, '');
  }

  /** Split into words; a break is allowed at spaces and after dashes/slashes. */
  function wordsOf(text) {
    const words = [];
    const spaced = []; // spaced[i]: a space precedes words[i]
    let cur = '';
    let space = false;
    for (const ch of text) {
      if (ch === ' ' || ch === '\t' || ch === '\n') {
        if (cur) words.push(cur), spaced.push(space), (cur = '');
        space = words.length > 0;
      } else {
        cur += ch;
        if (ch === '–' || ch === '—' || ch === '-' || ch === '/') {
          words.push(cur), spaced.push(space), (cur = ''), (space = false);
        }
      }
    }
    if (cur) words.push(cur), spaced.push(space);
    return { words, spaced };
  }

  /** Greedy wrap to maxW; overflow beyond maxLines is folded into an ellipsized last line. */
  function wrapGreedy(ctx, ws, maxW, maxLines) {
    const lines = [];
    let line = '';
    let i = 0;
    for (; i < ws.words.length; i++) {
      const word = ws.words[i];
      const cand = line ? line + (ws.spaced[i] ? ' ' : '') + word : word;
      if (!line || measure(ctx, cand) <= maxW) {
        line = cand;
        continue;
      }
      lines.push(line);
      if (lines.length === maxLines) break;
      line = word;
    }
    if (lines.length < maxLines) {
      lines.push(line);
      return { lines, overflow: lines.some((l) => measure(ctx, l) > maxW) };
    }
    // Out of lines: append the rest to the last line, then ellipsize it.
    let rest = lines[maxLines - 1];
    for (; i < ws.words.length; i++) rest += (ws.spaced[i] ? ' ' : '') + ws.words[i];
    lines[maxLines - 1] = rest;
    return { lines, overflow: true };
  }

  const wrapCache = boundedCache(128);
  /**
   * Wrap `text` into at most maxLines lines no wider than maxW, balancing line lengths
   * (narrowest width giving the same line count), so two-line titles look composed.
   */
  function wrapText(ctx, text, maxW, maxLines) {
    const key = ctx.font + '|' + Math.round(maxW) + '|' + maxLines + '|' + text;
    const hit = wrapCache.get(key);
    if (hit) return hit;
    const ws = wordsOf(text);
    let best = wrapGreedy(ctx, ws, maxW, maxLines);
    if (!best.overflow && best.lines.length > 1) {
      let lo = maxW * 0.5;
      let hi = maxW;
      for (let k = 0; k < 10; k++) {
        const mid = (lo + hi) / 2;
        const r = wrapGreedy(ctx, ws, mid, maxLines);
        if (!r.overflow && r.lines.length === best.lines.length) (hi = mid), (best = r);
        else lo = mid;
      }
    }
    const lines = best.lines.map((l) => fitText(ctx, l, maxW));
    return wrapCache.set(key, lines);
  }

  // Rich values: numbers in the number style, units in a smaller muted style, with
  // typographic spacing: a thin gap between a number and its unit, a full word gap
  // elsewhere. "12,4 km" -> 12,4␣km; "5 ó 49 p" -> 5 ó  49 p. A middle dot is a
  // separator: full size, muted, so "3 · 1 ó 02 p" does not read as "3. 1 ó".
  const T_NUM = 0;
  const T_UNIT = 1;
  const T_SPACE = 2;
  const T_SEP = 3;
  const TOKEN = /([-−]?\d(?:[\d.,:]|\s(?=\d))*)|(\s+)|(·)|([^\s\d·]+)/g;
  const runCache = boundedCache(512);
  function runsOf(text) {
    let runs = runCache.get(text);
    if (runs) return runs;
    runs = []; // flat: [str, type, str, type, …]
    let m;
    TOKEN.lastIndex = 0;
    while ((m = TOKEN.exec(text))) runs.push(m[0], m[1] ? T_NUM : m[2] ? T_SPACE : m[3] ? T_SEP : T_UNIT);
    return runCache.set(text, runs);
  }

  /** Style for rich(): number px, unit size ratio, colours, tabular digits. */
  function richStyle(weight, px, unitRatio, numColor, unitColor, tabular) {
    return { px, num: font(weight, NUM, px), unit: font(500, NUM, px * unitRatio), numColor, unitColor, tabular };
  }

  /**
   * Draw (or only measure, when draw=false) a rich value with its left baseline at x,y.
   * Tabular mode puts every digit in a fixed-width cell so live numbers do not wobble
   * from frame to frame. Returns the advance width.
   */
  function rich(ctx, text, x, y, st, draw) {
    const runs = runsOf(text);
    let cx = x;
    for (let r = 0; r < runs.length; r += 2) {
      const str = runs[r];
      const type = runs[r + 1];
      if (type === T_SPACE) {
        const thin = r > 0 && runs[r - 1] === T_NUM && runs[r + 3] === T_UNIT;
        cx += st.px * (thin ? 0.16 : 0.28);
        continue;
      }
      if (type === T_SEP) {
        ctx.font = st.num;
        if (draw) {
          ctx.fillStyle = st.unitColor;
          ctx.fillText(str, cx, y);
        }
        cx += measure(ctx, str);
        continue;
      }
      const isNum = type === T_NUM;
      ctx.font = isNum ? st.num : st.unit;
      if (draw) ctx.fillStyle = isNum ? st.numColor : st.unitColor;
      if (isNum && st.tabular) {
        const dw = digitWidth(ctx);
        for (const ch of str) {
          const w = measure(ctx, ch);
          const digit = ch >= '0' && ch <= '9';
          if (draw) ctx.fillText(ch, digit ? cx + (dw - w) / 2 : cx, y);
          cx += digit ? dw : w;
        }
      } else {
        if (draw) ctx.fillText(str, cx, y);
        cx += measure(ctx, str);
      }
    }
    return cx - x;
  }

  // ---------------------------------------------------------------------------
  // Shapes
  // ---------------------------------------------------------------------------
  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /** Dark translucent panel with a soft shadow and a hairline edge (no blur: cheap). */
  function panel(ctx, x, y, w, h, r, s, dev, fill) {
    roundRect(ctx, x, y, w, h, r);
    ctx.shadowColor = SHADOW;
    ctx.shadowBlur = 12 * s * dev;
    ctx.shadowOffsetY = 3 * s * dev;
    ctx.fillStyle = fill || PANEL;
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = Math.max(1 / dev, s);
    ctx.strokeStyle = PANEL_EDGE;
    ctx.stroke();
  }

  function setLetterSpacing(ctx, px) {
    if ('letterSpacing' in ctx) ctx.letterSpacing = px ? px + 'px' : '0px';
  }

  /** Map pin (teardrop, tip at the bottom) centred in a box of size r·2 around cx,cy. */
  function pin(ctx, cx, cy, r, color, holeColor) {
    const rho = r * 0.66;
    const c = cy - r * 0.3;
    const tip = cy + r;
    const a = Math.acos(rho / (tip - c));
    ctx.beginPath();
    ctx.moveTo(cx, tip);
    ctx.arc(cx, c, rho, Math.PI / 2 + a, Math.PI / 2 - a);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, c, rho * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = holeColor;
    ctx.fill();
  }

  /** Pause symbol (two rounded bars) for the stop badge. */
  function pauseIcon(ctx, cx, cy, r, color) {
    const bw = r * 0.5;
    const bh = r * 1.5;
    ctx.fillStyle = color;
    roundRect(ctx, cx - bw * 1.35, cy - bh / 2, bw, bh, bw * 0.3);
    ctx.fill();
    roundRect(ctx, cx + bw * 0.35, cy - bh / 2, bw, bh, bw * 0.3);
    ctx.fill();
  }

  // ---------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------
  function classify(W, H) {
    const r = W / H;
    if (r >= 1.3) return '16:9';
    if (r < 0.68) return '9:16';
    if (r < 0.9) return '4:5';
    return '1:1';
  }

  let lastLayout = null;

  /**
   * Safe zones and element anchors for an output of W×H (output px).
   * Returns { format, s, W, H, safe, dock, corner, pop, title, summary, attribution }.
   */
  function layout(W, H, formatId) {
    let f = FORMATS[formatId] && Math.abs(FORMATS[formatId].ratio / (W / H) - 1) < 0.04 ? formatId : classify(W, H);
    if (lastLayout && lastLayout.W === W && lastLayout.H === H && lastLayout.format === f) return lastLayout;
    const F = FORMATS[f];
    const s = Math.min(W, H) / 1080;
    const m = F.margin;
    const safe = { x: m.left * s, y: m.top * s, w: W - (m.left + m.right) * s, h: H - (m.top + m.bottom) * s };
    const wide = f === '16:9';
    const scaled = (o) => {
      const r = {};
      for (const k in o) r[k] = typeof o[k] === 'number' && !UNSCALED.has(k) ? o[k] * s : o[k];
      return r;
    };
    const cornerH = F.corner * 1.9 * s;
    // Centred cards and pills sit on the frame's centre line with symmetric margins
    // (the wider side wins), so 9:16 stays clear of the button column yet looks centred.
    const side = Math.max(m.left, m.right) * s;
    const centerW = W - 2 * side;

    const dock = scaled(F.dock);
    dock.x = safe.x;
    dock.w = safe.w;
    dock.bottom = safe.y + safe.h;

    const title = scaled(F.title);
    title.maxW = wide ? W * F.title.maxW : centerW;
    title.x = wide ? safe.x : W / 2;
    // 16:9: vertically centred, left aligned. Vertical formats: upper third, below the safe top.
    title.cy = wide ? H * 0.47 : H * 0.27;
    title.minY = safe.y;

    const summary = scaled(F.summary);
    summary.w = wide ? Math.min(F.summary.maxW * s, safe.w) : centerW;
    summary.x = W / 2 - summary.w / 2;
    summary.cy = wide ? H / 2 : safe.y + safe.h / 2;

    lastLayout = {
      format: f,
      s,
      W,
      H,
      safe,
      dock,
      corner: { x: safe.x, y: safe.y, h: cornerH, px: F.corner * s, maxW: wide ? W * 0.42 : safe.w * 0.9 },
      pop: wide
        ? { x: safe.x, y: safe.y, align: 'left', px: F.pill * s, maxW: W * 0.42, below: cornerH + 14 * s }
        : { x: W / 2, y: H * 0.33, align: 'center', px: F.pill * s, maxW: centerW, below: 0 },
      title,
      summary,
      attribution: { x: safe.x, y: H - (wide ? 18 : 26) * s, px: F.attribution * s, maxW: W - 2 * safe.x },
    };
    return lastLayout;
  }

  // ---------------------------------------------------------------------------
  // Elevation profile (cached as two offscreen bitmaps per track + size + colour)
  // ---------------------------------------------------------------------------
  const profileCaches = new WeakMap(); // profile.ele array -> Map(key -> entry)

  /** min/max of the profile; ok=false when there is no usable elevation. */
  function profileStats(track) {
    const p = track && track.profile;
    const ele = p && p.ele;
    if (!ele || ele.length < 2 || !track.ele) return null;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < ele.length; i++) {
      const e = ele[i];
      if (e < lo) lo = e;
      if (e > hi) hi = e;
    }
    if (!isFinite(lo) || (lo === 0 && hi === 0)) return null;
    // Keep at least 30 m of vertical range so flat routes do not exaggerate GPS noise.
    const range = Math.max(hi - lo, 30);
    return { ele, lo: lo - (range - (hi - lo)) / 2, range, min: lo, max: hi };
  }

  function profileY(st, e, h) {
    const top = h * 0.16;
    const bottom = h * 0.04;
    return top + (1 - (e - st.lo) / st.range) * (h - top - bottom);
  }

  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  /** Render the area+line chart into an offscreen canvas (device pixels). */
  function renderProfile(st, w, h, dev, lineColor, fillTop, fillBottom) {
    const cw = Math.max(1, Math.ceil(w * dev));
    const ch = Math.max(1, Math.ceil(h * dev));
    const c = makeCanvas(cw, ch);
    const g = c.getContext('2d');
    g.scale(cw / w, ch / h);
    const n = st.ele.length;
    g.beginPath();
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * w;
      const y = profileY(st, st.ele[i], h);
      if (i) g.lineTo(x, y);
      else g.moveTo(x, y);
    }
    const lw = Math.max(1.5, h * 0.03);
    g.lineJoin = 'round';
    g.lineWidth = lw;
    g.strokeStyle = lineColor;
    g.save();
    g.lineTo(w, h);
    g.lineTo(0, h);
    g.closePath();
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, fillTop);
    grad.addColorStop(1, fillBottom);
    g.fillStyle = grad;
    g.fill();
    g.restore();
    // Re-trace only the line so the stroke does not run along the bottom edge.
    g.beginPath();
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * w;
      const y = profileY(st, st.ele[i], h);
      if (i) g.lineTo(x, y);
      else g.moveTo(x, y);
    }
    g.stroke();
    return { canvas: c, cw, ch };
  }

  function profileBitmaps(st, w, h, dev, color) {
    let byKey = profileCaches.get(st.ele);
    if (!byKey) profileCaches.set(st.ele, (byKey = new Map()));
    // min/max in the key: an in-place elevation fill (DEM) invalidates the bitmaps.
    const key = Math.round(w * dev) + 'x' + Math.round(h * dev) + '|' + color + '|' + st.min + '|' + st.max;
    let e = byKey.get(key);
    if (!e) {
      if (byKey.size > 6) byKey.clear();
      e = {
        base: renderProfile(st, w, h, dev, 'rgba(255,255,255,0.55)', 'rgba(255,255,255,0.20)', 'rgba(255,255,255,0.03)'),
        done: renderProfile(st, w, h, dev, color, rgba(color, 0.6), rgba(color, 0.12)),
      };
      byKey.set(key, e);
    }
    return e;
  }

  function trackLength(track) {
    if (track.stats && track.stats.distance > 0) return track.stats.distance;
    return track.d && track.d.length ? track.d[track.d.length - 1] : 0;
  }

  /**
   * Elevation profile with progress fill and cursor; with opts.trim the parts outside
   * [d0,d1] are dimmed and opts.showHandles draws the trim handles (UI scrubber).
   */
  function drawProfile(ctx, x, y, w, h, track, progress01, opts) {
    if (!(w > 0 && h > 0) || !track) return;
    opts = opts || {};
    const color = /^#[0-9a-f]{6}$/i.test(opts.color || '') ? opts.color : DEFAULT_ACCENT;
    const p = clamp01(progress01);
    const st = profileStats(track);
    const dev = deviceScale(ctx);
    const hair = 1 / dev;
    ctx.save();
    let cy;
    if (st) {
      const bm = profileBitmaps(st, w, h, dev, color);
      ctx.drawImage(bm.base.canvas, x, y, w, h);
      if (p > 0) {
        const sw = Math.max(1, bm.done.cw * p);
        ctx.drawImage(bm.done.canvas, 0, 0, sw, bm.done.ch, x, y, (sw / bm.done.cw) * w, h);
      }
      const f = p * (st.ele.length - 1);
      const i = Math.min(st.ele.length - 2, Math.floor(f));
      cy = y + profileY(st, st.ele[i] + (st.ele[i + 1] - st.ele[i]) * (f - i), h);
    } else {
      // No elevation: a slim rounded progress bar, vertically centred.
      const bh = Math.max(3, Math.min(h, 10 * Math.max(hair, h / 40)));
      const by = y + (h - bh) / 2;
      roundRect(ctx, x, by, w, bh, bh / 2);
      ctx.fillStyle = 'rgba(255,255,255,0.22)';
      ctx.fill();
      if (p > 0) {
        roundRect(ctx, x, by, Math.max(bh, w * p), bh, bh / 2);
        ctx.fillStyle = color;
        ctx.fill();
      }
      cy = by + bh / 2;
    }

    const total = trackLength(track);
    if (opts.trim && total > 0) {
      const x0 = x + w * clamp01(opts.trim[0] / total);
      const x1 = x + w * clamp01(opts.trim[1] / total);
      ctx.fillStyle = 'rgba(11,15,13,0.62)';
      if (x0 > x) ctx.fillRect(x, y, x0 - x, h);
      if (x1 < x + w) ctx.fillRect(x1, y, x + w - x1, h);
      if (opts.showHandles) {
        trimHandle(ctx, x0, y, h, dev);
        trimHandle(ctx, x1, y, h, dev);
      }
    }

    // Cursor: a fine vertical line under an accent dot riding the profile.
    const cx = x + w * p;
    const r = Math.max(3.5, Math.min(h * 0.085, h / 2));
    if (st) {
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      const lw = Math.max(hair, h * 0.018);
      ctx.fillRect(cx - lw / 2, cy, lw, y + h - cy);
    }
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = Math.max(hair, r * 0.42);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.restore();
  }

  function trimHandle(ctx, hx, y, h, dev) {
    const lw = Math.max(2 / dev, h * 0.03);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(hx - lw / 2, y, lw, h);
    const gw = Math.max(8 / dev, h * 0.16);
    const gh = h * 0.46;
    roundRect(ctx, hx - gw / 2, y + (h - gh) / 2, gw, gh, gw / 2);
    ctx.fill();
    ctx.lineWidth = Math.max(1 / dev, lw * 0.6);
    ctx.strokeStyle = 'rgba(11,15,13,0.7)';
    ctx.stroke();
  }

  // ---------------------------------------------------------------------------
  // Track-derived strings (date lines), cached per track + time zone
  // ---------------------------------------------------------------------------
  const dateCache = new WeakMap();
  function dates(track, settings) {
    const tz = (settings && settings.tz) || track.tz;
    let d = dateCache.get(track);
    if (!d || d.tz !== tz || d.t0 !== track.t0) {
      const fmt = T3.fmt;
      const ok = track.t0 != null && isFinite(track.t0) && fmt;
      d = {
        tz,
        t0: track.t0,
        short: ok && fmt.dateShort ? fmt.dateShort(track.t0, tz) : '',
        long: ok && fmt.date ? fmt.date(track.t0, tz) : '',
      };
      dateCache.set(track, d);
    }
    return d;
  }

  // ---------------------------------------------------------------------------
  // HUD pieces
  // ---------------------------------------------------------------------------
  const cellBuf = []; // reused per frame: keys of the live cells to show

  /** Bottom dock: elevation profile on top, live stats below, one card. */
  function drawDock(ctx, L, hud, track, show, accent, dev) {
    const live = hud.live;
    const D = L.dock;
    const s = L.s;
    cellBuf.length = 0;
    if (live) for (const k of LIVE_KEYS) if (live[k] != null && live[k] !== '') cellBuf.push(k);
    const liveA = cellBuf.length ? clamp01(live.alpha) : 0;
    // The director sets profile.alpha 0 when there is nothing to plot (no elevation, or
    // switched off): then the strip takes no room at all.
    const profA = show.profile !== false && hud.profile && track && track.profile ? clamp01(hud.profile.alpha) : 0;
    const prof = profA > 0.004 ? hud.profile : null;
    const cardA = Math.max(liveA, profA);
    if (cardA <= 0.004) return;

    const n = cellBuf.length;
    const cols = n ? (D.cols ? Math.min(D.cols, n) : n) : 0;
    const rows = cols ? Math.ceil(n / cols) : 0;
    const singleRow = rows === 1;
    // A single-row dock (16:9, 1:1) shows the clock larger; the row grows to fit it.
    const clockScale = singleRow ? D.clock : 1;
    const tallest = cellBuf[0] === 'clock' ? clockScale : 1;
    const rowH = D.label * CAP + D.labelGap + D.value * tallest * CAP;
    const profH = prof ? (profileStats(track) ? D.profile : D.flat) : 0;
    const statsH = rows ? rows * rowH + (rows - 1) * D.rowGap : 0;
    const sep = prof && rows ? D.gap * 2 : 0;
    const h = D.pad * 2 + profH + sep + statsH;
    const x = D.x;
    const w = D.w;
    const y = D.bottom - h;

    ctx.globalAlpha = cardA;
    panel(ctx, x, y, w, h, 18 * s, s, dev);
    const ix = x + D.pad;
    const iw = w - D.pad * 2;
    let cy = y + D.pad;

    if (prof) {
      ctx.globalAlpha = profA;
      drawProfile(ctx, ix, cy, iw, profH, track, prof.progress, { color: accent });
      cy += profH;
      if (rows) {
        ctx.globalAlpha = Math.min(profA, liveA);
        ctx.fillStyle = HAIRLINE;
        ctx.fillRect(ix, cy + D.gap - s / 2, iw, Math.max(s, 1 / dev));
        cy += sep;
      }
    }
    if (!rows || liveA <= 0.004) return;

    ctx.globalAlpha = liveA;
    const colW = iw / cols;
    const cellPad = singleRow ? 22 * s : 0; // breathing room after the divider
    const labelStyle = font(500, TXT, D.label);
    for (let c = 0; c < n; c++) {
      const key = cellBuf[c];
      const col = c % cols;
      const row = (c / cols) | 0;
      const cx = ix + col * colW + (col ? cellPad : 0);
      const top = cy + row * (rowH + D.rowGap);
      const maxW = colW - (col ? cellPad : 0) - 16 * s;

      if (singleRow && col) {
        ctx.fillStyle = HAIRLINE;
        ctx.fillRect(ix + col * colW - s / 2, top - 2 * s, Math.max(s, 1 / dev), rowH + 4 * s);
      }
      // Label (small caps-like uppercase, tracked out)
      ctx.font = labelStyle;
      setLetterSpacing(ctx, D.label * 0.08);
      ctx.fillStyle = MUTED;
      ctx.fillText(fitText(ctx, LIVE_LABELS[key], maxW), cx, top + D.label * CAP);
      setLetterSpacing(ctx, 0);

      // Value, bottom-aligned on the row baseline; shrunk uniformly if it would overflow.
      const vpx = key === 'clock' ? D.value * clockScale : D.value;
      const big = richStyle(600, vpx, 0.56, INK, MUTED, true);
      const extra = key === 'dist' && live.distTotal ? ' ' + live.distTotal : '';
      const small = extra ? richStyle(500, vpx * 0.56, 1, MUTED, MUTED, false) : null;
      const text = String(live[key]);
      const vw = rich(ctx, text, 0, 0, big, false);
      const ew = extra ? rich(ctx, extra, 0, 0, small, false) : 0;
      const base = top + rowH;
      const k = Math.min(1, maxW / (vw + ew));
      ctx.save();
      ctx.translate(cx, base);
      if (k < 1) ctx.scale(k, k);
      rich(ctx, text, 0, 0, big, true);
      if (extra) rich(ctx, extra, vw, 0, small, true);
      ctx.restore();
    }
  }

  /** Small persistent title line (body): accent tick, title, short date. */
  function drawCorner(ctx, L, track, settings, alpha, accent, dev) {
    const C = L.corner;
    const s = L.s;
    const name = track && track.name ? String(track.name) : '';
    if (!name || alpha <= 0.004) return 0;
    const date = dates(track, settings).short;
    const padX = C.px * 0.7;
    const tick = 4 * s;
    const gap = C.px * 0.55;
    ctx.font = font(500, TXT, C.px * 0.78);
    const dw = date ? measure(ctx, date) : 0;
    ctx.font = font(600, NUM, C.px);
    const avail = C.maxW - padX * 2 - tick - gap - (date ? dw + gap : 0);
    const title = fitText(ctx, name, Math.max(avail, C.px * 3));
    const tw = measure(ctx, title);
    const w = padX * 2 + tick + gap + tw + (date ? gap + dw : 0);
    const h = C.h;
    ctx.globalAlpha = alpha;
    panel(ctx, C.x, C.y, w, h, h / 2.4, s, dev);
    roundRect(ctx, C.x + padX, C.y + h * 0.28, tick, h * 0.44, tick / 2);
    ctx.fillStyle = accent;
    ctx.fill();
    const base = C.y + h / 2 + (C.px * CAP) / 2;
    ctx.fillStyle = INK;
    ctx.fillText(title, C.x + padX + tick + gap, base);
    if (date) {
      ctx.font = font(500, TXT, C.px * 0.78);
      ctx.fillStyle = MUTED;
      ctx.fillText(date, C.x + padX + tick + gap + tw + gap, base);
    }
    return h;
  }

  /** Pop-in pill: kind 'badge' (accent, pause icon) or 'place' (dark, pin icon). */
  function drawPill(ctx, L, item, kind, anchorX, anchorY, accent, dev) {
    const P = L.pop;
    const s = L.s;
    const a = clamp01(item.alpha);
    if (a <= 0.004 || !item.text) return;
    const px = P.px;
    const h = px * 1.9;
    const padX = px * 0.62;
    const icon = px * 0.62; // icon radius
    const gap = px * 0.42;
    const badge = kind === 'badge';
    const fg = badge ? inkOn(accent) : INK;

    // Place names may carry an elevation tail ("Csomád · 1 147 m"): render it muted.
    const text = String(item.text);
    const cut = badge ? -1 : text.indexOf(' · ');
    const head = cut > 0 ? text.slice(0, cut) : text;
    const tail = cut > 0 ? text.slice(cut) : '';
    const fHead = font(600, NUM, px);
    const fTail = font(500, NUM, px);
    ctx.font = fTail;
    const tailW = tail ? measure(ctx, tail) : 0;
    ctx.font = fHead;
    const maxText = P.maxW - padX * 2 - icon * 2 - gap;
    const headFit = fitText(ctx, head, Math.max(px * 3, maxText - tailW));
    const headW = measure(ctx, headFit);
    const w = padX * 2 + icon * 2 + gap + headW + (headFit === head ? tailW : 0);
    const x = P.align === 'left' ? anchorX : anchorX - w / 2;
    const y = anchorY - h / 2;

    ctx.save();
    ctx.globalAlpha = a;
    const sc = item.scale > 0 ? item.scale : 1;
    if (sc !== 1) {
      const ox = P.align === 'left' ? x : anchorX;
      ctx.translate(ox, anchorY);
      ctx.scale(sc, sc);
      ctx.translate(-ox, -anchorY);
    }
    panel(ctx, x, y, w, h, h / 2, s, dev, badge ? accent : PANEL);
    const icx = x + padX + icon * 0.85;
    if (badge) pauseIcon(ctx, icx, anchorY, icon * 0.62, fg);
    else pin(ctx, icx, anchorY - icon * 0.08, icon * 0.86, accent, 'rgba(11,15,13,0.9)');
    const tx = x + padX + icon * 2 + gap;
    const base = anchorY + (px * CAP) / 2;
    ctx.font = fHead;
    ctx.fillStyle = fg;
    ctx.fillText(headFit, tx, base);
    if (tail && headFit === head) {
      ctx.font = fTail;
      ctx.fillStyle = MUTED;
      ctx.fillText(tail, tx + headW, base);
    }
    ctx.restore();
  }

  function drawPops(ctx, L, hud, cornerShownH, accent, dev) {
    const P = L.pop;
    const items = [];
    if (hud.badge && hud.badge.alpha > 0.004 && hud.badge.text) items.push([hud.badge, 'badge']);
    if (hud.place && hud.place.alpha > 0.004 && hud.place.text) items.push([hud.place, 'place']);
    if (!items.length) return;
    const step = P.px * 1.9 + 12 * L.s;
    if (P.align === 'left') {
      let y = P.y + (cornerShownH ? P.below : 0) + (P.px * 1.9) / 2;
      for (const [it, kind] of items) {
        drawPill(ctx, L, it, kind, P.x, y, accent, dev);
        y += step;
      }
    } else {
      let y = P.y - ((items.length - 1) * step) / 2;
      for (const [it, kind] of items) {
        drawPill(ctx, L, it, kind, P.x, y, accent, dev);
        y += step;
      }
    }
  }

  /** Intro title card: accent tick, title (≤ 2 balanced lines), date line, headline stats. */
  function drawTitleCard(ctx, L, t, accent, dev) {
    const a = clamp01(t.alpha);
    if (a <= 0.004) return;
    const T = L.title;
    const s = L.s;
    const center = T.align === 'center';
    const innerMax = T.maxW - T.pad * 2;
    const fTitle = font(700, NUM, T.title);
    ctx.font = fTitle;
    const lines = wrapText(ctx, String(t.text || ''), innerMax, T.lines);
    let contentW = 0;
    for (const l of lines) contentW = Math.max(contentW, measure(ctx, l));
    const fSub = font(500, TXT, T.sub);
    ctx.font = fSub;
    const sub = t.sub ? fitText(ctx, String(t.sub), innerMax) : '';
    if (sub) contentW = Math.max(contentW, measure(ctx, sub));
    const stStyle = richStyle(600, T.stats, 0.66, INK, MUTED, false);
    const stats = t.stats ? String(t.stats) : '';
    const statsW = stats ? rich(ctx, stats, 0, 0, stStyle, false) : 0;
    const statsK = statsW > innerMax ? innerMax / statsW : 1;
    contentW = Math.max(contentW, statsW * statsK, 240 * s);

    const tickH = 5 * s;
    const lineH = T.title * 1.08;
    const subGap = T.title * 0.3 + 6 * s; // clears the title's descenders
    const h =
      T.pad + tickH + 26 * s + T.title * CAP + (lines.length - 1) * lineH + (sub ? subGap + T.sub * CAP : 0) + (stats ? 26 * s + T.stats * CAP : 0) + T.pad;
    const w = contentW + T.pad * 2;
    const x = center ? T.x - w / 2 : T.x;
    const y = Math.max(T.minY, T.cy - h / 2) + (1 - a) * 14 * s; // gentle rise while fading in

    ctx.save();
    ctx.globalAlpha = a;
    panel(ctx, x, y, w, h, 18 * s, s, dev);
    ctx.textAlign = center ? 'center' : 'left';
    const tx = center ? x + w / 2 : x + T.pad;
    let cy = y + T.pad;
    roundRect(ctx, center ? tx - 28 * s : tx, cy, 56 * s, tickH, tickH / 2);
    ctx.fillStyle = accent;
    ctx.fill();
    cy += tickH + 26 * s + T.title * CAP;
    ctx.font = fTitle;
    ctx.fillStyle = INK;
    for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], tx, cy + i * lineH);
    cy += (lines.length - 1) * lineH;
    if (sub) {
      cy += subGap + T.sub * CAP;
      ctx.font = fSub;
      ctx.fillStyle = MUTED;
      ctx.fillText(sub, tx, cy);
    }
    if (stats) {
      cy += 26 * s + T.stats * CAP;
      ctx.textAlign = 'left';
      const sw = statsW * statsK;
      ctx.translate(center ? tx - sw / 2 : tx, cy);
      if (statsK < 1) ctx.scale(statsK, statsK);
      rich(ctx, stats, 0, 0, stStyle, true);
    }
    ctx.restore();
  }

  const upperCache = boundedCache(64);
  const upper = (t) => upperCache.get(t) || upperCache.set(t, String(t).toLocaleUpperCase('hu'));

  /** Outro summary card: title, date, accent rule, grid of big values. */
  function drawSummary(ctx, L, sum, track, settings, accent, dev) {
    const a = clamp01(sum.alpha);
    if (a <= 0.004) return;
    const S = L.summary;
    const s = L.s;
    const rows = [];
    for (const r of sum.rows || []) if (r && r[1] != null && r[1] !== '') rows.push(r);
    const name = sum.title || (track && track.name) || '';
    const sub = sum.sub != null ? sum.sub : track ? dates(track, settings).long : '';
    const innerW = S.w - S.pad * 2;

    const fTitle = font(700, NUM, S.title);
    ctx.font = fTitle;
    const lines = name ? wrapText(ctx, String(name), innerW, S.lines) : [];
    const fSub = font(500, TXT, S.sub);
    ctx.font = fSub;
    const subFit = sub ? fitText(ctx, String(sub), innerW) : '';

    const cols = Math.max(1, Math.min(S.cols, rows.length));
    const nRows = Math.ceil(rows.length / cols);
    const colW = innerW / cols;
    const cellH = S.label * CAP + 14 * s + S.value * CAP;
    const rowGap = 50 * s;
    const lineH = S.title * 1.06;
    const subGap = S.title * 0.3 + 6 * s;
    const tickH = 5 * s;
    const headH = tickH + 26 * s + (lines.length ? S.title * CAP + (lines.length - 1) * lineH : 0) + (subFit ? subGap + S.sub * CAP : 0);
    const gridH = nRows ? 36 * s + 1 + 38 * s + nRows * cellH + (nRows - 1) * rowGap : 0;
    const h = S.pad * 2 + headH + gridH;
    const x = S.x;
    const y = S.cy - h / 2 + (1 - a) * 18 * s;

    ctx.save();
    ctx.globalAlpha = a;
    panel(ctx, x, y, S.w, h, 22 * s, s, dev);
    const ix = x + S.pad;
    let cy = y + S.pad;
    roundRect(ctx, ix, cy, 56 * s, tickH, tickH / 2);
    ctx.fillStyle = accent;
    ctx.fill();
    cy += tickH + 26 * s;
    if (lines.length) {
      cy += S.title * CAP;
      ctx.font = fTitle;
      ctx.fillStyle = INK;
      for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], ix, cy + i * lineH);
      cy += (lines.length - 1) * lineH;
    }
    if (subFit) {
      cy += subGap + S.sub * CAP;
      ctx.font = fSub;
      ctx.fillStyle = MUTED;
      ctx.fillText(subFit, ix, cy);
    }
    if (nRows) {
      cy += 36 * s;
      ctx.fillStyle = HAIRLINE;
      ctx.fillRect(ix, cy, innerW, Math.max(s, 1 / dev));
      cy += 38 * s;
      const fLabel = font(500, TXT, S.label);
      const big = richStyle(600, S.value, 0.5, INK, MUTED, false);
      for (let i = 0; i < rows.length; i++) {
        const col = i % cols;
        const row = (i / cols) | 0;
        const cx = ix + col * colW;
        const top = cy + row * (cellH + rowGap);
        const maxW = colW - 20 * s;
        ctx.font = fLabel;
        setLetterSpacing(ctx, S.label * 0.08);
        ctx.fillStyle = MUTED;
        ctx.fillText(fitText(ctx, upper(rows[i][0]), maxW), cx, top + S.label * CAP);
        setLetterSpacing(ctx, 0);
        const v = String(rows[i][1]);
        const vw = rich(ctx, v, 0, 0, big, false);
        const k = Math.min(1, maxW / vw);
        ctx.save();
        ctx.translate(cx, top + cellH);
        if (k < 1) ctx.scale(k, k);
        rich(ctx, v, 0, 0, big, true);
        ctx.restore();
      }
    }
    ctx.restore();
  }

  /** Licence attribution: always on, small, 60 % white with a soft shadow; wraps if long. */
  /** Maker's mark, bottom-right on every frame (always on). */
  const WATERMARK = 'Túra 3D · KABAI S.R.L. · kabai.ro';

  function drawAttribution(ctx, L, text, dev) {
    const A = L.attribution;
    ctx.globalAlpha = 1;
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 4 * L.s * dev;
    ctx.shadowOffsetY = 1 * L.s * dev;
    // Watermark first: the licence line wraps in the room left of it.
    const wmPx = A.px * 1.15;
    ctx.font = font(600, TXT, wmPx);
    const wmW = ctx.measureText(WATERMARK).width;
    const right = A.x + A.maxW;
    ctx.fillStyle = 'rgba(255,255,255,0.78)';
    ctx.textAlign = 'right';
    ctx.fillText(WATERMARK, right, A.y);
    ctx.textAlign = 'left';
    if (text) {
      ctx.font = font(500, TXT, A.px);
      const lines = wrapText(ctx, String(text), Math.max(A.maxW * 0.3, A.maxW - wmW - 16 * L.s), 3);
      ctx.fillStyle = 'rgba(255,255,255,0.6)';
      const lh = A.px * 1.3;
      for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], A.x, A.y - (lines.length - 1 - i) * lh);
    }
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------
  /**
   * Draw the whole overlay for one Frame. W×H are output pixels (ctx may be pre-scaled).
   * opts: { attribution: string, previewScale?: number (ignored, see contract notes) }.
   */
  function draw(ctx, W, H, frame, track, settings, opts) {
    if (!ctx || !frame || !frame.hud || !(W > 0 && H > 0)) return;
    const hud = frame.hud;
    const show = (settings && settings.show) || {};
    const L = layout(W, H, settings && settings.format);
    const accent = accentOf(settings);
    const dev = deviceScale(ctx);

    ctx.save();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.globalAlpha = 1;
    setLetterSpacing(ctx, 0);

    drawDock(ctx, L, hud, track, show, accent, dev);
    ctx.globalAlpha = 1;

    const cornerA = show.title !== false && hud.live ? clamp01(hud.live.alpha) : 0;
    const cornerH = drawCorner(ctx, L, track, settings, cornerA, accent, dev);
    ctx.globalAlpha = 1;
    drawPops(ctx, L, hud, cornerH, accent, dev);
    if (hud.title) drawTitleCard(ctx, L, hud.title, accent, dev);
    if (hud.summary) drawSummary(ctx, L, hud.summary, track, settings, accent, dev);
    drawAttribution(ctx, L, opts && opts.attribution, dev); // + KABAI watermark

    const fade = clamp01(hud.fade);
    if (fade > 0) {
      ctx.globalAlpha = fade;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
    }
    ctx.restore();
  }

  let fontsPromise = null;
  /** Load every font face the HUD uses (both unicode subsets). Never rejects. */
  function loadFonts() {
    if (!fontsPromise) {
      const fonts = typeof document !== 'undefined' && document.fonts;
      if (!fonts || !fonts.load) return Promise.resolve();
      const sample = 'Aá Őő Űű Șș Țț 0123456789';
      const faces = ['500 20px Barlow', '600 20px Barlow', "500 20px 'Barlow Semi Condensed'", "600 20px 'Barlow Semi Condensed'", "700 20px 'Barlow Semi Condensed'"];
      fontsPromise = Promise.all(faces.map((f) => fonts.load(f, sample))).then(
        () => undefined,
        () => undefined
      );
    }
    return fontsPromise;
  }

  T3.Hud = { draw, drawProfile, layout, loadFonts };
})();
