// Túra 3D — js/ui.js
// App shell: start screen, loading, editor (letterboxed WYSIWYG preview, transport + profile scrubber with
// trim handles, settings panel / bottom sheet), export dialog, toasts, error boundary, keyboard, drag-drop,
// settings persistence, sample route, ?src= dev loader, licences dialog.
//
// Contract notes:
// - The preview Director is built for the real output size ({w,h} of the chosen format, opts.preview=true);
//   the preview map gets zoomOffset = log2(frameCssW / out.w). A stage resize therefore never rebuilds the
//   Director, and the preview frames are the same frames the exporter renders.
// - The title typed by the user is written into Track.name of the effective (trimmed) track, which is the
//   object Director, Hud and Exporter read.
// - Scrubber x axis = route distance of the full (untrimmed) selection, spanning the canvas edge to edge.
//   T3.Hud.drawProfile receives progress01 relative to that full distance and trim [d0,d1] in the same
//   metres; the trim handles are DOM sliders owned by the UI (showHandles:false).
// - Exporter onProgress: the percentage is computed from frame/total (the scale of `pct` is not pinned).
// - Free look (user dragged the preview map): applyFrame keeps running for dot/trail, with frame.cam replaced
//   by the map's current camera so the view does not jump back until Play / "Vissza a követéshez".
(function () {
  'use strict';

  const T3 = (window.T3 = window.T3 || {});
  const $ = (id) => document.getElementById(id);
  const SVGNS = 'http://www.w3.org/2000/svg';
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

  // ---------------------------------------------------------------------------------------------
  // Environment
  // ---------------------------------------------------------------------------------------------
  const UA = navigator.userAgent || '';
  const IS_IOS = /iPad|iPhone|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const IS_CHROMIUM = !!navigator.userAgentData || /Chrom(e|ium)\//.test(UA); // Chrome, Edge…: "use Chrome" is no help
  const IS_MOBILE = IS_IOS || /Android|Mobi/i.test(UA) || matchMedia('(pointer: coarse)').matches;
  const ALLOW_4K = !IS_MOBILE;
  const MQ_DESKTOP = matchMedia('(min-width: 900px)');
  const MQ_REDUCED = matchMedia('(prefers-reduced-motion: reduce)');
  const MAX_FILE_BYTES = 150 * 1024 * 1024;

  // Start-screen backdrop: the Făgăraș ridge, looking north across the main crest.
  const BG_VIEW = { center: [24.70, 45.555], zoom: 11.7, pitch: 72, bearing: -8 };
  const BG_ORBIT_DEG_PER_S = 1.6;

  // ---------------------------------------------------------------------------------------------
  // Option catalogues (Hungarian copy lives here; data catalogues come from core.js)
  // ---------------------------------------------------------------------------------------------
  const CAMERAS = [
    { id: 'film', name: 'Filmes (ajánlott)', desc: 'Követi a pontot, a szép helyeken körbenéz.', icon: 'i-cam-film' },
    { id: 'bird', name: 'Madártávlat', desc: 'Magasabbról, nyugodtan halad.', icon: 'i-cam-bird' },
    { id: 'orbit', name: 'Körbe', desc: 'Lassan körbeforog a pont körül.', icon: 'i-cam-orbit' },
  ];
  const IMAGERY = [
    { id: 'sat', name: 'Műhold', icon: 'i-sat' },
    { id: 'topo', name: 'Turistatérkép', icon: 'i-topo' },
  ];
  const ICON_SYMBOLS = { horse: 'i-horse', hike: 'i-hike', bike: 'i-bike', dot: 'i-dot' };
  const SHOW_LABELS = [
    ['title', 'Cím és dátum az elején'],
    ['clock', 'Pontos idő (óra)'],
    ['elapsed', 'Eltelt idő'],
    ['dist', 'Megtett táv'],
    ['speed', 'Sebesség'],
    ['ele', 'Magasság'],
    ['place', 'Helynevek a szép pontoknál'],
    ['profile', 'Magassági görbe'],
    ['summary', 'Összegzés a végén'],
  ];
  const ADV_TOGGLES = [
    ['compressStops', 'Megállók gyorsítása', 'A hosszú pihenők pár pillanat alatt elmúlnak.'],
    ['highlights', 'Kiemelt pontok', 'A csúcson és a nevezetes helyeken lassít és körbenéz.'],
    ['showAhead', 'Útvonal előre látszik', 'Halványan mutatja, merre megy még a pont.'],
  ];
  const FPS_OPTS = [
    { id: 30, name: '30', desc: 'Ajánlott' },
    { id: 60, name: '60', desc: 'Simább, de kétszer annyi ideig készül' },
  ];
  const SCALE_OPTS = [
    { id: 1, name: 'Full HD', desc: 'Ajánlott' },
    { id: 2, name: '4K', desc: 'Élesebb, de sokkal lassabban készül' },
  ];
  const TIMEZONES = [
    ['Europe/Budapest', 'Magyarország'],
    ['Europe/Bucharest', 'Románia'],
    ['Europe/Bratislava', 'Szlovákia'],
    ['Europe/Vienna', 'Ausztria'],
    ['Europe/Belgrade', 'Szerbia'],
    ['Europe/Zagreb', 'Horvátország'],
    ['Europe/Ljubljana', 'Szlovénia'],
    ['Europe/Kyiv', 'Ukrajna'],
    ['Europe/Berlin', 'Németország'],
    ['Europe/Rome', 'Olaszország'],
    ['Europe/London', 'Egyesült Királyság'],
    ['UTC', 'Egyezményes világidő (UTC)'],
  ];
  // Settings that only change the look of the map/HUD: no Director rebuild needed.
  const VISUAL_KEYS = new Set(['color', 'icon', 'imagery', 'labels', 'exaggeration', 'showAhead']);

  // ---------------------------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------------------------
  const S = {
    settings: null,
    raw: null,            // RawFile
    infos: [],            // T3.trackInfo per raw track
    fileLabel: '',
    selection: [],
    full: null,           // Track of the selection (untrimmed)
    others: [],           // unselected tracks, drawn faintly
    trim: null,           // [d0, d1] metres in `full`, null = whole route
    stopsOff: [],         // [from, to] (epoch s) of stops switched off one by one; absolute, so trimming keeps them
    rides: [],            // one per loaded file, by start time: { name, bytes (null: sample), raw, title, edits, done }
    ride: 0,              // index of the open one; each gets its own video
    merged: false,        // all of them in one video instead
    mergedEdits: null,    // edits of the merged video while a single ride is open
    light: 0,             // LIGHT index: smaller video after the phone ran out of memory
    defaultTitle: '',
    title: '',
    track: null,          // effective Track (trimmed), what Director/Hud/Exporter see
    director: null,
    vt: 0,
    playing: false,
    free: false,
    lastProgress: 0,      // frame.progress of the last rendered frame (trimmed-track metres)
    frameW: 0, frameH: 0, zoomOffset: 0,
    map: null,            // preview T3.MapView
    exporting: false,
    abort: null,
    result: null,         // { url, file }
    sheetOpen: false,
    loadToken: 0,
  };

  // ---------------------------------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------------------------------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function icon(id, cls) {
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('class', cls || 'ic');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVGNS, 'use');
    use.setAttribute('href', '#' + id);
    svg.append(use);
    return svg;
  }

  const nextPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

  function isUserError(err) {
    return !!(T3.UserError && err instanceof T3.UserError);
  }

  function userMessage(err) {
    if (isUserError(err)) return err.message;
    const m = err && err.message ? err.message : String(err || 'ismeretlen hiba');
    return 'Hiba történt: ' + m;
  }

  // ---------------------------------------------------------------------------------------------
  // Toasts + error boundary
  // ---------------------------------------------------------------------------------------------
  const recentToasts = new Map();

  function toast(msg, kind) {
    kind = kind || 'info';
    const now = performance.now();
    if (now - (recentToasts.get(msg) || -1e9) < 4000) return; // de-duplicate bursts
    recentToasts.set(msg, now);

    const box = $('toasts');
    const t = el('div', 'toast toast-' + kind);
    t.append(icon(kind === 'error' ? 'i-alert' : kind === 'ok' ? 'i-check' : 'i-info'));
    t.append(el('p', 'toast-text', msg));
    const close = el('button', 'icon-btn toast-close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Üzenet bezárása');
    close.append(icon('i-close'));
    t.append(close);

    const remove = () => {
      clearTimeout(timer);
      if (t.isConnected) t.remove();
    };
    close.addEventListener('click', remove);
    const timer = setTimeout(remove, kind === 'error' ? 9000 : 5500);

    box.append(t);
    while (box.children.length > 3) box.firstElementChild.remove();
  }

  function reportError(err) {
    if (err && err.name === 'AbortError') return;
    toast(userMessage(err), 'error');
  }

  window.addEventListener('error', (e) => {
    // Benign browser notice, not an application error.
    if (!e.error && /ResizeObserver loop/i.test(e.message || '')) return;
    reportError(e.error || e.message);
  });
  window.addEventListener('unhandledrejection', (e) => reportError(e.reason));

  // ---------------------------------------------------------------------------------------------
  // Settings (persisted, validated)
  // ---------------------------------------------------------------------------------------------
  function loadSettings() {
    const d = T3.DEFAULT_SETTINGS;
    const s = Object.assign({}, d, { show: Object.assign({}, d.show) });
    const saved = T3.store.get('settings', null);
    if (!saved || typeof saved !== 'object') {
      if (IS_MOBILE || !MQ_DESKTOP.matches) s.format = '9:16';
      return s;
    }
    const oneOf = (v, list) => list.some((x) => x === v);
    if (oneOf(saved.format, T3.FORMATS.map((f) => f.id))) s.format = saved.format;
    if (Number.isFinite(saved.duration)) s.duration = clamp(Math.round(saved.duration), 10, 180);
    if (oneOf(saved.fps, [30, 60])) s.fps = saved.fps;
    if (oneOf(saved.scale, [1, 2])) s.scale = ALLOW_4K ? saved.scale : 1;
    if (oneOf(saved.color, T3.COLORS.map((c) => c.id))) s.color = saved.color;
    if (saved.iconPicked && oneOf(saved.icon, T3.ICONS.map((c) => c.id))) { s.icon = saved.icon; s.iconPicked = true; } // older saves carry the old emoji default
    if (oneOf(saved.camera, CAMERAS.map((c) => c.id))) s.camera = saved.camera;
    if (oneOf(saved.imagery, IMAGERY.map((c) => c.id))) s.imagery = saved.imagery;
    if (Number.isFinite(saved.exaggeration)) s.exaggeration = clamp(saved.exaggeration, 1, 2.5);
    if (Number.isFinite(saved.camZoom)) s.camZoom = clamp(saved.camZoom, -2, 1.5);
    for (const k of ['labels', 'compressStops', 'highlights', 'showAhead']) {
      if (typeof saved[k] === 'boolean') s[k] = saved[k];
    }
    if (saved.show && typeof saved.show === 'object') {
      for (const k of Object.keys(s.show)) if (typeof saved.show[k] === 'boolean') s.show[k] = saved.show[k];
    }
    if (saved.tz === null || oneOf(saved.tz, TIMEZONES.map((z) => z[0]))) s.tz = saved.tz;
    return s;
  }

  function saveSettings() {
    T3.store.set('settings', S.settings);
  }

  const currentFormat = () => T3.FORMATS.find((f) => f.id === S.settings.format) || T3.FORMATS[0];
  const currentColor = () => T3.COLORS.find((c) => c.id === S.settings.color) || T3.COLORS[0];
  const currentTz = () => S.settings.tz || (S.track || S.full || {}).tz || Intl.DateTimeFormat().resolvedOptions().timeZone;

  function attributionText() {
    return T3.ATTRIBUTION[S.settings.imagery] + (S.settings.labels ? T3.ATTRIBUTION.labels : '');
  }

  function applyAccent() {
    const c = currentColor();
    const root = document.documentElement.style;
    root.setProperty('--accent', c.hex);
    // Dark text reads better on every preset except red.
    root.setProperty('--accent-ink', c.id === 'red' ? '#ffffff' : '#12160f');
  }

  function setSetting(key, value) {
    S.settings[key] = value;
    saveSettings();
    if (key === 'color') applyAccent();
    if (VISUAL_KEYS.has(key)) {
      if (S.map) S.map.applySettings(S.settings);
      requestRender();
      return;
    }
    if (key === 'format') {
      layoutStage();
      rebuild();
      return;
    }
    if (key === 'tz') {
      renderTrackList();
      renderRouteInfo();
    }
    scheduleRebuild(false);
  }

  // ---------------------------------------------------------------------------------------------
  // Screens + busy states
  // ---------------------------------------------------------------------------------------------
  const inEditor = () => !$('editor').hidden;

  function setBusy(text) {
    const editorVisible = inEditor();
    const startBox = $('startStatus');
    const stageBox = $('stageStatus');
    startBox.hidden = !text || editorVisible;
    stageBox.hidden = !text || !editorVisible;
    if (text) $(editorVisible ? 'stageStatusText' : 'startStatusText').textContent = text;
    $('drop').classList.toggle('is-busy', !!text && !editorVisible);
    for (const id of ['pickBtn', 'sampleBtn']) $(id).disabled = !!text && !editorVisible;
    $('makeBtn').disabled = !!text || !S.director;
  }

  function showLoadError(err) {
    const msg = userMessage(err);
    if (inEditor()) {
      toast(msg, 'error');
    } else {
      const p = $('startError');
      p.textContent = msg;
      p.hidden = false;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Start screen background map
  // ---------------------------------------------------------------------------------------------
  let bg = null;
  let bgRaf = 0;

  function startBgMap() {
    if (!T3.MapView || !window.maplibregl) return;
    const host = $('bgmap');
    try {
      bg = new T3.MapView(host, {
        interactive: false,
        pixelRatio: Math.min(window.devicePixelRatio || 1, IS_MOBILE ? 1 : 1.5),
        settings: Object.assign({}, S.settings, { imagery: 'sat', labels: false, exaggeration: 1.5 }),
        attributionControl: false,
      });
    } catch (_) {
      bg = null; // no WebGL: the CSS backdrop stays
      return;
    }
    const mine = bg;
    mine.ready.then(() => {
      if (bg !== mine) return;
      mine.map.jumpTo(BG_VIEW);
      host.classList.add('is-on');
      $('bgAttrib').textContent = T3.ATTRIBUTION.sat;
      if (!MQ_REDUCED.matches) {
        let last = 0;
        let bearing = BG_VIEW.bearing;
        const spin = (ts) => {
          if (bg !== mine) return;
          if (last) bearing += ((ts - last) / 1000) * BG_ORBIT_DEG_PER_S;
          last = ts;
          mine.map.setBearing(bearing);
          bgRaf = requestAnimationFrame(spin);
        };
        bgRaf = requestAnimationFrame(spin);
      }
    }, () => {
      // WebGL unavailable: keep the static backdrop; the editor reports the problem if the user goes on.
      if (bg === mine) stopBgMap();
    });
  }

  function stopBgMap() {
    cancelAnimationFrame(bgRaf);
    bgRaf = 0;
    if (bg) {
      const old = bg;
      bg = null;
      old.destroy();
    }
    $('bgAttrib').textContent = '';
  }

  // ---------------------------------------------------------------------------------------------
  // Loading pipeline
  // ---------------------------------------------------------------------------------------------
  function pickFile() {
    if (S.exporting) return;
    $('fileInput').click();
  }

  /** Runs a load as the newest one: errors are shown unless something newer has started meanwhile. True when it finished as the newest. */
  async function loading(work) {
    if (S.exporting) return false;
    const token = ++S.loadToken;
    $('startError').hidden = true;
    try {
      await work(token);
      return token === S.loadToken;
    } catch (err) {
      if (token !== S.loadToken) return false;
      runGuard.clear();
      setBusy(null);
      showLoadError(err);
      return false;
    }
  }

  /** `session`: what sessionOf() gave before a crash, to continue there. */
  function loadFiles(files, session, light) {
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length || S.exporting) return Promise.resolve(false);
    if (list.reduce((a, f) => a + f.size, 0) > MAX_FILE_BYTES) {
      showLoadError(new T3.UserError(list.length > 1 ? 'Ezek a fájlok együtt túl nagyok (több mint 150 MB).'
        : 'Ez a fájl túl nagy (több mint 150 MB). Biztos, hogy egy túra nyomvonala?'));
      return Promise.resolve(false);
    }
    return loading(async (token) => {
      setBusy('Fájl beolvasása…');
      const items = [];
      for (const f of list) {
        items.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
        if (token !== S.loadToken) return;
      }
      await openFiles(items, token, session, light);
    });
  }
  const loadFile = (file) => loadFiles(file ? [file] : []);
  const loadBytes = (name, bytes) => loading((token) => openFiles([{ name, bytes }], token));

  /** Several files at once: every file is a ride with its own video, made one after the other. */
  async function openFiles(items, token, session, light) {
    const rides = [];
    const bad = [];
    for (let i = 0; i < items.length; i++) {
      setBusy(items.length > 1 ? `Fájl beolvasása (${i + 1}/${items.length})…` : 'Fájl beolvasása…');
      await nextPaint();
      try {
        const raw = await T3.parse(items[i].name, items[i].bytes);
        // With several files, find an unusable one now, not after the first video.
        const full = items.length > 1 ? T3.buildTrack(raw, T3.defaultSelection(raw)) : null;
        rides.push(Object.assign({}, items[i], { raw, title: full ? full.name : '', start: full ? full.t0 : NaN, edits: null, done: false }));
      } catch (err) {
        if (items.length === 1) throw err;
        bad.push(`${items[i].name}: ${userMessage(err)}`);
      }
      if (token !== S.loadToken) return;
    }
    if (!rides.length) throw new T3.UserError(bad[0]);
    const key = (r) => (Number.isFinite(r.start) ? r.start : Infinity);
    rides.sort((a, b) => (key(a) === key(b) ? 0 : key(a) - key(b)));

    let ride = 0;
    let merged = false;
    let mergedEdits = null;
    if (session && Array.isArray(session.rides) && session.rides.length === rides.length) {
      session.rides.forEach((x, i) => { rides[i].edits = x.edits; rides[i].done = x.done; });
      ride = clamp(session.ride || 0, 0, rides.length - 1);
      merged = !!session.merged && rides.length > 1;
      mergedEdits = session.mergedEdits || null;
    }
    bad.slice(0, 3).forEach((m) => toast(m, 'error'));
    await openRoute({ rides, ride, merged, mergedEdits, light: light || 0 }, token);
  }

  const loadSample = () => loading(async (token) => {
    setBusy('Minta túra betöltése…');
    await nextPaint();
    const rides = [{ name: T3.sample.name, bytes: null, raw: T3.sample.build(), title: '', edits: null, done: false }];
    await openRoute({ rides, ride: 0, merged: false, mergedEdits: null, light: 0 }, token);
  });

  // ---------------------------------------------------------------------------------------------
  // Rides: several files, one video each
  // ---------------------------------------------------------------------------------------------
  /** Puts the open route's edits away, so that coming back to it finds them. */
  function stashEdits() {
    if (!S.full) return;
    const edits = { selection: S.selection, trim: S.trim, title: S.title, stopsOff: S.stopsOff };
    if (S.merged) S.mergedEdits = edits;
    else S.rides[S.ride].edits = edits;
  }

  /** The part of the session that is kept (without the files) for reopening it after a crash. */
  const sessionOf = (q) => ({
    ride: q.ride, merged: q.merged, mergedEdits: q.mergedEdits,
    rides: q.rides.map((r) => ({ edits: r.edits, done: r.done })),
  });
  const filesOf = (q) => q.rides.filter((r) => r.bytes).map((r) => ({ name: r.name, bytes: r.bytes }));
  const labelOf = (q) => (q.merged ? `${q.rides.length} fájl egy videóban` : q.rides[q.ride].name);
  const manyRides = () => S.rides.length > 1 && !S.merged;
  const rideSuffix = () => (manyRides() ? ` (${S.ride + 1}/${S.rides.length})` : '');

  /** The next ride whose video is not saved yet, or -1. */
  function nextRide() {
    if (!manyRides()) return -1;
    for (let k = 1; k < S.rides.length; k++) {
      const i = (S.ride + k) % S.rides.length;
      if (!S.rides[i].done) return i;
    }
    return -1;
  }

  let switching = null; // the tab tapped last, until it is open
  function switchRide(ride, merged) {
    const now = switching || S;
    if (S.exporting || (merged === now.merged && (merged || ride === now.ride))) return;
    stashEdits();
    const mine = switching = { ride, merged };
    loading((token) => openRoute({ rides: S.rides, ride, merged, mergedEdits: S.mergedEdits, light: S.light }, token))
      .finally(() => { if (switching === mine) switching = null; });
  }

  function renderRides() {
    const bar = $('rideBar');
    const many = S.rides.length > 1;
    bar.hidden = !many;
    $('makeBtn').lastChild.textContent = manyRides() ? `${S.ride + 1}. videó készítése` : 'Videó készítése';
    const hadFocus = bar.contains(document.activeElement);
    bar.textContent = '';
    if (!many) return;
    const add = (text, on, done, pick) => {
      const b = el('button', 'ride-tab');
      b.type = 'button';
      b.setAttribute('aria-pressed', String(on));
      if (done) b.append(icon('i-check', 'ic'));
      b.append(el('span', null, text));
      if (done) b.append(el('span', 'visually-hidden', ' (elmentve)'));
      b.addEventListener('click', pick);
      bar.append(b);
    };
    S.rides.forEach((r, i) => {
      const on = !S.merged && i === S.ride;
      const title = (on ? S.title : r.edits && r.edits.title) || r.title || r.name;
      add(`${i + 1}. ${title}`, on, r.done, () => switchRide(i, false));
    });
    add('Egy közös videó', S.merged, false, () => switchRide(S.ride, true));
    const open = bar.querySelector('[aria-pressed="true"]');
    if (hadFocus) open.focus({ preventScroll: true });
    bar.scrollLeft = open.offsetLeft - (bar.clientWidth - open.offsetWidth) / 2;
  }

  function mergeRaw(parts) {
    const tracks = [];
    const pick = [];
    for (const r of parts) {
      const base = tracks.length;
      T3.defaultSelection(r).forEach((i) => pick.push(base + i));
      tracks.push(...r.tracks);
    }
    const raw = {
      name: parts[0].name,
      tracks,
      wpts: parts.flatMap((r) => r.wpts || []),
      warnings: [...new Set(parts.flatMap((r) => r.warnings || []))],
    };
    const starts = tracks.map((rt) => T3.trackInfo(rt).start);
    const key = (i) => (Number.isFinite(starts[i]) ? starts[i] : Infinity);
    const selection = pick.sort((a, b) => key(a) - key(b) || a - b);
    return { raw, selection };
  }

  /** Works out the route of session `q` (rides, ride, merged): throws before anything of the open one is touched. */
  function prepareRoute(q) {
    const r = q.rides[q.ride];
    const { raw, selection } = q.merged ? mergeRaw(q.rides.map((x) => x.raw)) : { raw: r.raw, selection: T3.defaultSelection(r.raw) };
    const edits = (q.merged ? q.mergedEdits : r.edits) || {};
    const kept = edits.selection && edits.selection.length && edits.selection.every((i) => i < raw.tracks.length);
    const sel = kept ? edits.selection : selection;
    return { q, raw, edits, selection: sel, full: T3.buildTrack(raw, sel) };
  }

  /** Makes a prepared route the open one. */
  function commitRoute({ q, raw, edits, selection, full }) {
    setPlaying(false);
    switching = null;
    clearTimeout(rebuildTimer); // a pending rebuild belongs to the route that is closing
    Object.assign(S, { rides: q.rides, ride: q.ride, merged: q.merged, mergedEdits: q.mergedEdits, light: q.light });
    S.raw = raw;
    S.infos = raw.tracks.map((rt) => T3.trackInfo(rt));
    S.fileLabel = labelOf(q);
    S.selection = selection;
    S.full = full;
    S.trim = edits.trim || null;
    S.stopsOff = edits.stopsOff || [];
    S.defaultTitle = full.name;
    S.title = edits.title || full.name;
    S.track = null;
    S.director = null;
    S.vt = 0;
    exitFree();
    S.others = buildOthers();

    $('fileLabel').textContent = S.fileLabel;
    $('titleInput').value = S.title;
    renderTrackList();
    renderRides();
  }

  async function openRoute(q, token) {
    const tracks = q.merged ? 0 : q.rides[q.ride].raw.tracks.length;
    setBusy(tracks > 1 ? `Útvonal feldolgozása (${tracks} szakasz)…` : 'Útvonal feldolgozása…');
    await nextPaint();
    if (token !== S.loadToken) return;
    const route = prepareRoute(q);
    // From here on the 3D map starts: if the phone kills the page, the next start explains it.
    if (IS_MOBILE) await runGuard.start('load', { files: filesOf(q), name: labelOf(q), light: q.light, session: sessionOf(q) });
    if (token !== S.loadToken) return;
    commitRoute(route);

    setBusy('Térkép betöltése…');
    await enterEditor();
    if (token !== S.loadToken) return;

    renderRides(); // the first time the bar had no size yet to scroll in
    rebuild(true);
    route.raw.warnings.slice(0, 2).forEach((w) => toast(w, 'info'));
    ensureElevation(route.full);

    // Let the first view load before playing, so the intro does not run over empty tiles.
    await S.map.settle(6000);
    if (token !== S.loadToken) return;
    runGuard.stage('edit');
    setBusy(null);
    if (!MQ_REDUCED.matches) setPlaying(true);
  }

  function buildOthers() {
    const out = [];
    const raw = S.raw;
    if (raw.tracks.length > 30) return out; // drawing dozens of faint tracks adds nothing
    raw.tracks.forEach((_, i) => {
      if (S.selection.includes(i)) return;
      try {
        out.push(T3.buildTrack(raw, [i]));
      } catch (_) {
        // A track with fewer than two usable points simply is not drawn.
      }
    });
    return out;
  }

  function ensureElevation(full) {
    if (full.ele || typeof T3.sampleElevation !== 'function') return null;
    return T3.fillElevation(full).then(() => {
      if (S.full === full && full.ele) scheduleRebuild(true);
    }, () => {
      // DEM unavailable (offline): the route simply has no altitude data.
    });
  }

  // One in-flight map creation: a second file loaded while the first map is still starting must not create a second
  // MapView in #pmap (leaked WebGL context, S.map pointing at the hidden one).
  let mapPromise = null;

  function enterEditor() {
    if (S.map) return Promise.resolve();
    if (!mapPromise) mapPromise = createEditorMap().finally(() => { mapPromise = null; });
    return mapPromise;
  }

  async function createEditorMap() {
    $('start').hidden = true;
    $('editor').hidden = false;
    setBusy('Térkép betöltése…');
    syncPanelMode();
    layoutStage();
    stopBgMap();
    let mv = null;
    try {
      mv = new T3.MapView($('pmap'), {
        interactive: true,
        pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
        settings: S.settings,
        attributionControl: false,
      });
      await mv.ready;
    } catch (err) {
      if (mv) mv.destroy();
      $('editor').hidden = true;
      $('start').hidden = false;
      throw isUserError(err)
        ? err
        : new T3.UserError('A térkép nem indult el. A böngészőben ki van kapcsolva a 3D grafika (WebGL)?');
    }
    S.map = mv;
    mv.onUserInteract(onUserInteract);
    mv.applySettings(S.settings);
  }

  // ---------------------------------------------------------------------------------------------
  // Track / Director rebuilds
  // ---------------------------------------------------------------------------------------------
  let rebuildTimer = 0;
  let pendingTrack = false;
  let seekAfterRebuild = null; // 'start' | 'end' after a trim drag

  function scheduleRebuild(trackChanged) {
    pendingTrack = pendingTrack || trackChanged;
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => rebuild(false), 150);
  }

  const fullDistance = () => (S.full ? S.full.d[S.full.n - 1] : 0);
  const currentTrim = () => S.trim || [0, fullDistance()];

  function effectiveTrack() {
    const total = fullDistance();
    if (S.trim && (S.trim[0] > 1 || S.trim[1] < total - 1)) {
      try {
        return T3.trim(S.full, S.trim[0], S.trim[1]);
      } catch (err) {
        S.trim = null;
        positionTrimHandles();
        reportError(err);
      }
    }
    return S.full;
  }

  function rebuild(trackChanged) {
    clearTimeout(rebuildTimer);
    if (!S.full) return;
    if (trackChanged || pendingTrack || !S.track) {
      S.track = effectiveTrack();
      applyStopsOff();
      if (S.map) S.map.setTrack(S.track, S.others); // phones: no preview map while videos are being made
      renderRouteInfo();
    }
    pendingTrack = false;
    S.track.name = S.title.trim() || S.defaultTitle;

    const fmt = currentFormat();
    try {
      S.director = new T3.Director(S.track, S.settings, { w: fmt.w, h: fmt.h }, { preview: true });
    } catch (err) {
      S.director = null;
      setBusy(null);
      reportError(err);
      return;
    }
    if (seekAfterRebuild) {
      const ph = S.director.phases;
      S.vt = seekAfterRebuild === 'start' ? ph.bodyStart : ph.bodyEnd;
      seekAfterRebuild = null;
    }
    S.vt = clamp(S.vt, 0, S.director.duration);
    $('tTot').textContent = T3.fmt.durShort(Math.round(S.director.duration));
    $('scrub').setAttribute('aria-valuemax', String(Math.round(S.director.duration)));
    $('makeBtn').disabled = !!mapPromise;
    positionTrimHandles();
    requestRender();
  }

  // ---------------------------------------------------------------------------------------------
  // Preview loop (rAF only while playing or when something needs a redraw)
  // ---------------------------------------------------------------------------------------------
  let raf = 0;
  let lastTs = 0;
  let lastAriaSecond = -1;

  function requestRender() {
    if (!raf && S.director) raf = requestAnimationFrame(tick);
  }

  function tick(ts) {
    raf = 0;
    if (!S.director || !S.map) return;
    if (S.playing) {
      const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.1) : 0;
      lastTs = ts;
      S.vt += dt;
      if (S.vt >= S.director.duration) {
        S.vt = S.director.duration;
        setPlaying(false);
      }
    }
    renderFrame();
    if (S.playing) raf = requestAnimationFrame(tick);
  }

  function renderFrame() {
    const frame = S.director.frameAt(S.vt);
    S.lastProgress = frame.progress;
    S.map.applyFrame(S.free ? withCurrentCamera(frame) : frame, { zoomOffset: S.zoomOffset, mode: 'preview' });
    drawHud(frame);
    drawScrub();
    updateTimeReadout();
  }

  function withCurrentCamera(frame) {
    const m = S.map.map;
    const c = m.getCenter();
    return Object.assign({}, frame, {
      cam: { center: [c.lng, c.lat], zoom: m.getZoom() - S.zoomOffset, pitch: m.getPitch(), bearing: m.getBearing() },
    });
  }

  function drawHud(frame) {
    const c = $('hudCanvas');
    const ctx = c.getContext('2d');
    const fmt = currentFormat();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    const k = c.width / fmt.w;
    ctx.setTransform(k, 0, 0, k, 0, 0);
    T3.Hud.draw(ctx, fmt.w, fmt.h, frame, S.track, S.settings, { attribution: attributionText(), previewScale: k });
  }

  function updateTimeReadout() {
    const sec = Math.floor(S.vt);
    if (sec === lastAriaSecond) return;
    lastAriaSecond = sec;
    const cur = T3.fmt.durShort(sec);
    $('tCur').textContent = cur;
    const s = $('scrub');
    s.setAttribute('aria-valuenow', String(sec));
    s.setAttribute('aria-valuetext', `${cur} / ${$('tTot').textContent}`);
  }

  function setPlaying(on) {
    on = !!on && !!S.director;
    if (on && S.vt >= S.director.duration - 0.05) S.vt = 0;
    if (on) exitFree();
    S.playing = on;
    lastTs = 0;
    const btn = $('playBtn');
    btn.setAttribute('aria-label', on ? 'Megállítás' : 'Lejátszás');
    btn.querySelector('use').setAttribute('href', on ? '#i-pause' : '#i-play');
    btn.classList.toggle('is-playing', on);
    if (on) requestRender();
  }

  const togglePlay = () => setPlaying(!S.playing);

  function seekTo(vt) {
    if (!S.director) return;
    S.vt = clamp(vt, 0, S.director.duration);
    lastAriaSecond = -1;
    requestRender();
  }

  const seekBy = (fraction) => S.director && seekTo(S.vt + fraction * S.director.duration);

  function onUserInteract() {
    setPlaying(false);
    if (!S.free) {
      S.free = true;
      $('freePill').hidden = false;
    }
  }

  function exitFree() {
    if (!S.free) return;
    S.free = false;
    $('freePill').hidden = true;
    requestRender();
  }

  // ---------------------------------------------------------------------------------------------
  // Stage layout (letterboxed format frame)
  // ---------------------------------------------------------------------------------------------
  function layoutStage() {
    if (!inEditor()) return;
    const area = $('stageArea');
    const pad = MQ_DESKTOP.matches ? 24 : 10;
    const aw = area.clientWidth - 2 * pad;
    const ah = area.clientHeight - 2 * pad;
    if (aw < 40 || ah < 40) return;
    const fmt = currentFormat();
    let w = aw;
    let h = (w * fmt.h) / fmt.w;
    if (h > ah) {
      h = ah;
      w = (h * fmt.w) / fmt.h;
    }
    w = Math.floor(w);
    h = Math.floor(h);
    if (w === S.frameW && h === S.frameH) return;
    S.frameW = w;
    S.frameH = h;
    S.zoomOffset = Math.log2(w / fmt.w);
    const frame = $('frame');
    frame.style.width = w + 'px';
    frame.style.height = h + 'px';
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const hud = $('hudCanvas');
    hud.width = Math.round(w * dpr);
    hud.height = Math.round(h * dpr);
    if (S.map) S.map.resize();
    requestRender();
  }

  // ---------------------------------------------------------------------------------------------
  // Scrubber + trim handles
  // ---------------------------------------------------------------------------------------------
  let scrubW = 0;
  let scrubH = 0;

  function sizeScrub() {
    const c = $('scrub');
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    scrubW = w;
    scrubH = h;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    drawScrub();
  }

  function drawScrub() {
    const c = $('scrub');
    if (!scrubW || !S.full) return;
    const ctx = c.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    const k = c.width / scrubW;
    ctx.setTransform(k, 0, 0, k, 0, 0);
    const total = fullDistance();
    const p01 = total > 0 ? clamp((currentTrim()[0] + S.lastProgress) / total, 0, 1) : 0;
    T3.Hud.drawProfile(ctx, 0, 0, scrubW, scrubH, S.full, p01, {
      trim: currentTrim(),
      showHandles: false,
      color: currentColor().hex,
    });
  }

  function xToDist(clientX) {
    const r = $('scrub').getBoundingClientRect();
    return clamp((clientX - r.left) / r.width, 0, 1) * fullDistance();
  }

  function seekToFullDist(d) {
    if (!S.director) return;
    const [a, b] = currentTrim();
    const ph = S.director.phases;
    if (d <= a) seekTo(ph.bodyStart);
    else if (d >= b) seekTo(ph.bodyEnd);
    else seekTo(S.director.trackTimeToVideo(d - a));
  }

  function bindScrubber() {
    const c = $('scrub');
    let dragging = false;
    let resume = false;
    c.addEventListener('pointerdown', (e) => {
      if (!S.director || (e.pointerType === 'mouse' && e.button !== 0)) return;
      dragging = true;
      resume = S.playing;
      setPlaying(false);
      c.setPointerCapture(e.pointerId);
      seekToFullDist(xToDist(e.clientX));
    });
    c.addEventListener('pointermove', (e) => {
      if (dragging) seekToFullDist(xToDist(e.clientX));
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      if (resume) setPlaying(true);
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('lostpointercapture', end);

    c.addEventListener('keydown', (e) => {
      if (!S.director || e.altKey || e.ctrlKey || e.metaKey) return;
      const D = S.director.duration;
      const step = e.shiftKey ? 0.1 : 0.02;
      switch (e.key) {
        case 'ArrowLeft': case 'ArrowDown': seekBy(-step); break;
        case 'ArrowRight': case 'ArrowUp': seekBy(step); break;
        case 'PageDown': seekBy(-0.1); break;
        case 'PageUp': seekBy(0.1); break;
        case 'Home': seekTo(0); break;
        case 'End': seekTo(D); break;
        case ' ': case 'Enter': if (!e.repeat) togglePlay(); break;
        default: return;
      }
      e.preventDefault();
    });
  }

  function minTrimGap() {
    const total = fullDistance();
    return Math.min(total, Math.max(100, total * 0.03));
  }

  function setTrimEdge(which, d) {
    const total = fullDistance();
    if (!(total > 0)) return;
    const gap = minTrimGap();
    let [a, b] = currentTrim();
    if (which === 0) a = clamp(d, 0, b - gap);
    else b = clamp(d, a + gap, total);
    S.trim = a <= 1 && b >= total - 1 ? null : [a, b];
    seekAfterRebuild = which === 0 ? 'start' : 'end';
    positionTrimHandles();
    drawScrub();
    scheduleRebuild(true);
  }

  function positionTrimHandles() {
    const total = fullDistance();
    const [a, b] = currentTrim();
    const pairs = [[$('trimA'), a], [$('trimB'), b]];
    for (const [h, d] of pairs) {
      h.style.left = (total > 0 ? (d / total) * 100 : 0) + '%';
      h.setAttribute('aria-valuemax', String(Math.round(total)));
      h.setAttribute('aria-valuenow', String(Math.round(d)));
      h.setAttribute('aria-valuetext', T3.fmt.km(d));
    }
  }

  function bindTrimHandle(h, which) {
    let dragging = false;
    h.addEventListener('pointerdown', (e) => {
      if (!S.full || (e.pointerType === 'mouse' && e.button !== 0)) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      setPlaying(false);
      h.setPointerCapture(e.pointerId);
      h.focus({ preventScroll: true });
    });
    h.addEventListener('pointermove', (e) => {
      if (dragging) setTrimEdge(which, xToDist(e.clientX));
    });
    const end = () => { dragging = false; };
    h.addEventListener('pointerup', end);
    h.addEventListener('pointercancel', end);
    h.addEventListener('lostpointercapture', end);

    h.addEventListener('keydown', (e) => {
      if (!S.full || e.altKey || e.ctrlKey || e.metaKey) return;
      const total = fullDistance();
      const step = total * (e.shiftKey ? 0.05 : 0.01);
      const cur = currentTrim()[which];
      switch (e.key) {
        case 'ArrowLeft': case 'ArrowDown': setTrimEdge(which, cur - step); break;
        case 'ArrowRight': case 'ArrowUp': setTrimEdge(which, cur + step); break;
        case 'PageDown': setTrimEdge(which, cur - total * 0.1); break;
        case 'PageUp': setTrimEdge(which, cur + total * 0.1); break;
        case 'Home': setTrimEdge(which, 0); break;
        case 'End': setTrimEdge(which, total); break;
        default: return;
      }
      e.preventDefault();
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Panel: generic controls
  // ---------------------------------------------------------------------------------------------
  function radioTiles(container, name, items, current, onPick, fill) {
    container.textContent = '';
    for (const it of items) {
      const lab = el('label', 'tile');
      const inp = el('input', 'visually-hidden');
      inp.type = 'radio';
      inp.name = name;
      inp.value = String(it.id);
      inp.checked = String(it.id) === String(current);
      inp.addEventListener('change', () => { if (inp.checked) onPick(it.id); });
      const body = el('span', 'tile-body');
      fill(body, it);
      lab.append(inp, body);
      container.append(lab);
    }
  }

  function checkRadio(container, value) {
    for (const inp of container.querySelectorAll('input[type=radio]')) inp.checked = inp.value === String(value);
  }

  function toggleButton(label, desc, pressed, onChange) {
    const b = el('button', 'toggle');
    b.type = 'button';
    b.setAttribute('aria-pressed', String(!!pressed));
    const text = el('span', 'toggle-text');
    text.append(el('span', 'toggle-label', label));
    if (desc) text.append(el('span', 'toggle-desc', desc));
    const sw = el('span', 'switch');
    sw.setAttribute('aria-hidden', 'true');
    b.append(text, sw);
    b.addEventListener('click', () => {
      const v = b.getAttribute('aria-pressed') !== 'true';
      b.setAttribute('aria-pressed', String(v));
      onChange(v);
    });
    return b;
  }

  function secondsLabel(s) {
    if (s < 60) return `${s} mp`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m} perc ${r} mp` : `${m} perc`;
  }

  function tzLabel(id) {
    const z = TIMEZONES.find((x) => x[0] === id);
    return z ? z[1] : id;
  }

  function buildPanel() {
    const st = S.settings;

    $('titleInput').addEventListener('input', (e) => {
      S.title = e.target.value;
      renderRides();
      scheduleRebuild(false);
    });

    radioTiles($('formatTiles'), 'format', T3.FORMATS, st.format, (id) => setSetting('format', id), (body, f) => {
      const shape = el('span', 'aspect');
      shape.style.aspectRatio = `${f.w} / ${f.h}`;
      const text = el('span', 'tile-text');
      text.append(el('span', 'tile-name', f.name), el('span', 'tile-desc', `${f.id} · ${f.w}×${f.h}`));
      body.append(shape, text);
    });

    radioTiles($('durationTiles'), 'duration', T3.DURATIONS, st.duration, (sec) => {
      $('durRange').value = String(sec);
      $('durOut').textContent = secondsLabel(sec);
      setSetting('duration', sec);
    }, (body, d) => {
      body.classList.add('tile-center');
      body.append(el('span', 'tile-name', d.name), el('span', 'tile-desc', `${d.sec} mp`));
    });

    const colors = $('colorTiles');
    colors.textContent = '';
    for (const c of T3.COLORS) {
      const lab = el('label', 'swatch');
      const inp = el('input', 'visually-hidden');
      inp.type = 'radio';
      inp.name = 'color';
      inp.value = c.id;
      inp.checked = c.id === st.color;
      inp.addEventListener('change', () => { if (inp.checked) setSetting('color', c.id); });
      const dot = el('span', 'swatch-dot');
      dot.style.background = c.hex;
      lab.append(inp, dot, el('span', 'swatch-name', c.name));
      colors.append(lab);
    }

    radioTiles($('iconTiles'), 'icon', T3.ICONS, st.icon, (id) => { S.settings.iconPicked = true; setSetting('icon', id); }, (body, it) => {
      body.classList.add('tile-center');
      body.append(icon(ICON_SYMBOLS[it.id] || 'i-dot', 'ic ic-lg'), el('span', 'tile-name', it.name));
    });

    radioTiles($('cameraTiles'), 'camera', CAMERAS, st.camera, (id) => setSetting('camera', id), (body, it) => {
      const text = el('span', 'tile-text');
      text.append(el('span', 'tile-name', it.name), el('span', 'tile-desc', it.desc));
      body.append(icon(it.icon, 'ic ic-lg'), text);
    });

    radioTiles($('imageryTiles'), 'imagery', IMAGERY, st.imagery, (id) => setSetting('imagery', id), (body, it) => {
      body.append(icon(it.icon, 'ic ic-lg'), el('span', 'tile-name', it.name));
    });

    const labels = $('labelsToggle');
    labels.textContent = '';
    labels.append(toggleButton('Helynevek a térképen', 'Falvak, hegyek, tavak neve magyarul', st.labels, (v) => setSetting('labels', v)));

    const show = $('showToggles');
    show.textContent = '';
    const setShow = (key, v) => {
      S.settings.show[key] = v;
      saveSettings();
      if (S.map) S.map.applySettings(S.settings); // the preview map keeps its own copy (stop dots)
      scheduleRebuild(false);
    };
    for (const [key, label] of SHOW_LABELS) show.append(toggleButton(label, null, st.show[key], (v) => setShow(key, v)));

    // Stops: one switch for all of them; the list below it has a switch per stop.
    const syncStops = (on) => { $('stopsPick').hidden = !on; };
    const stopsAll = $('stopsAll');
    stopsAll.textContent = '';
    stopsAll.append(toggleButton('Megállók a videón', 'Fehér pont a térképen, felirat, és rövid megállás.', st.show.stops, (v) => { setShow('stops', v); syncStops(v); }));
    syncStops(st.show.stops);

    const cz = $('camZoomRange');
    cz.value = String(st.camZoom);
    const czLabel = (v) => {
      if (Math.abs(v) < 0.01) return 'Alap';
      const f = T3.fmt.num(Math.pow(2, Math.abs(v)), 1) + '×';
      return v > 0 ? f + ' közelebb' : f + ' távolabb';
    };
    $('camZoomOut').textContent = czLabel(st.camZoom);
    cz.addEventListener('input', () => {
      const v = Number(cz.value);
      $('camZoomOut').textContent = czLabel(v);
      setSetting('camZoom', v);
    });

    // Advanced
    const dur = $('durRange');
    dur.value = String(st.duration);
    $('durOut').textContent = secondsLabel(st.duration);
    dur.addEventListener('input', () => {
      const v = Number(dur.value);
      $('durOut').textContent = secondsLabel(v);
      checkRadio($('durationTiles'), v);
      setSetting('duration', v);
    });

    const ex = $('exRange');
    ex.value = String(st.exaggeration);
    const exLabel = (v) => T3.fmt.num(v, 1) + '×';
    $('exOut').textContent = exLabel(st.exaggeration);
    ex.addEventListener('input', () => {
      const v = Number(ex.value);
      $('exOut').textContent = exLabel(v);
      setSetting('exaggeration', v);
    });

    const adv = $('advToggles');
    adv.textContent = '';
    for (const [key, label, desc] of ADV_TOGGLES) {
      adv.append(toggleButton(label, desc, st[key], (v) => setSetting(key, v)));
    }

    const optFill = (body, it) => {
      const text = el('span', 'tile-text');
      text.append(el('span', 'tile-name', it.name), el('span', 'tile-desc', it.desc));
      body.append(text);
    };
    radioTiles($('fpsTiles'), 'fps', FPS_OPTS, st.fps, (v) => setSetting('fps', v), optFill);
    if (ALLOW_4K) radioTiles($('scaleTiles'), 'scale', SCALE_OPTS, st.scale, (v) => setSetting('scale', v), optFill);
    else $('scaleGroup').hidden = true;

    const tz = $('tzSelect');
    tz.textContent = '';
    tz.append(new Option('Automatikus', ''));
    for (const [id, name] of TIMEZONES) tz.append(new Option(name, id));
    tz.value = st.tz || '';
    tz.addEventListener('change', () => setSetting('tz', tz.value || null));
  }

  // ---------------------------------------------------------------------------------------------
  // Panel: route-dependent parts
  // ---------------------------------------------------------------------------------------------
  function rawTrackTz(rt) {
    if (S.settings.tz) return S.settings.tz;
    for (const seg of rt.segments) if (seg.length) return T3.tz.guess(seg[0].lat, seg[0].lon);
    return currentTz();
  }

  function renderTrackList() {
    const box = $('trackBox');
    const list = $('trackList');
    list.textContent = '';
    if (!S.raw || S.raw.tracks.length < 2) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const f = T3.fmt;
    S.raw.tracks.forEach((rt, i) => {
      const info = S.infos[i];
      const tz = rawTrackTz(rt);
      const meta = info.timed && info.start != null
        ? `${f.dateShort(info.start, tz)} · ${f.clock(info.start, tz)}–${f.clock(info.end, tz)} · ${f.km(info.distance)}`
        : `időadat nélkül · ${f.km(info.distance)}`;
      const li = el('li');
      const lab = el('label', 'track-item');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = S.selection.includes(i);
      cb.addEventListener('change', () => onTrackToggle(cb));
      cb.dataset.index = String(i);
      const text = el('span', 'track-text');
      text.append(el('span', 'track-name', rt.name || `${i + 1}. szakasz`), el('span', 'track-meta', meta));
      lab.append(cb, text);
      li.append(lab);
      list.append(li);
    });
  }

  function onTrackToggle(cb) {
    const boxes = Array.from($('trackList').querySelectorAll('input[type=checkbox]'));
    const sel = boxes.filter((b) => b.checked).map((b) => Number(b.dataset.index));
    if (!sel.length) {
      cb.checked = true;
      toast('Legalább egy szakasz maradjon bejelölve.', 'info');
      return;
    }
    let full;
    try {
      full = T3.buildTrack(S.raw, sel);
    } catch (err) {
      cb.checked = !cb.checked;
      reportError(err);
      return;
    }
    const titleWasDefault = S.title.trim() === '' || S.title === S.defaultTitle;
    S.selection = sel;
    S.full = full;
    S.trim = null;
    S.defaultTitle = full.name;
    if (titleWasDefault) {
      S.title = full.name;
      $('titleInput').value = S.title;
      renderRides();
    }
    S.others = buildOthers();
    S.vt = 0;
    ensureElevation(full);
    rebuild(true);
  }

  // Stops switched off one by one. Kept as absolute time ranges: trimming builds new stop objects.
  const stopRange = (st) => { const t = S.track; return [t.t0 / 1000 + t.t[st.a], t.t0 / 1000 + t.t[st.b]]; };
  const overlaps = (r, q) => r[0] < q[1] && q[0] < r[1];

  function applyStopsOff() {
    for (const st of S.track.stops) {
      const r = stopRange(st);
      st.off = S.stopsOff.some((q) => overlaps(r, q));
    }
  }

  function setStopOn(st, on) {
    const r = stopRange(st);
    S.stopsOff = S.stopsOff.filter((q) => !overlaps(r, q));
    if (!on) S.stopsOff.push(r);
    applyStopsOff();
    if (S.map) S.map.refreshStops();
    renderStats();
    scheduleRebuild(false);
  }

  function renderStats() {
    const t = S.track;
    const f = T3.fmt;
    const s = t.stats;
    const rows = [['Táv', f.km(s.distance)]];
    if (t.timed && s.total != null) rows.push(['Teljes idő', f.dur(s.total)]);
    if (t.timed && s.moving != null) rows.push(['Mozgásban', f.dur(s.moving)]);
    if (t.timed && s.avgMoving != null) rows.push(['Átlagsebesség', f.speed(s.avgMoving)]);
    if (t.ele) {
      rows.push(['Emelkedés', f.m(s.up)]);
      rows.push(['Legmagasabb pont', f.m(s.maxEle)]);
    }
    if (t.timed) {
      const on = t.stops.filter((x) => !x.off);
      rows.push(['Megállók', on.length ? `${on.length} (${f.dur(on.reduce((a, x) => a + x.dur, 0))})` : 'nincs']);
    }
    const dl = $('stats');
    dl.textContent = '';
    for (const [k, v] of rows) {
      const row = el('div', 'stat');
      row.append(el('dt', null, k), el('dd', null, v));
      dl.append(row);
    }
  }

  function renderRouteInfo() {
    const t = S.track;
    if (!t) return;
    const f = T3.fmt;
    const tz = currentTz();
    const s = t.stats;

    const date = $('dateLine');
    if (t.timed && t.t0 != null) {
      const end = s.total != null ? ` · ${f.clock(t.t0, tz)}–${f.clock(t.t0 + s.total * 1000, tz)}` : '';
      date.textContent = f.date(t.t0, tz) + end;
      date.hidden = false;
    } else {
      date.hidden = true;
    }

    renderStats();
    $('eleNote').hidden = t.eleSource !== 'dem';
    $('untimedNote').hidden = t.timed;
    renderStops();
    syncTzAutoLabel();
  }

  function renderStops() {
    const t = S.track;
    const sec = $('stopsSec');
    const list = $('stopList');
    list.textContent = '';
    if (!t || !t.timed || !t.stops.length) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    const f = T3.fmt;
    const tz = currentTz();
    for (const st of t.stops) {
      const li = el('li');
      const b = el('button', 'stop-item');
      b.type = 'button';
      const when = t.t0 != null && t.t ? f.clock(t.t0 + t.t[st.a] * 1000, tz) : '';
      b.append(icon('i-pin'), el('span', 'stop-when', when), el('span', 'stop-name', st.name || 'Megálló'), el('span', 'stop-dur', f.dur(st.dur)));
      b.setAttribute('aria-label', `Ugrás a megállóhoz: ${when} ${st.name || 'Megálló'}, ${f.dur(st.dur)}`);
      b.addEventListener('click', () => {
        if (!S.director) return;
        setPlaying(false);
        seekTo(S.director.trackTimeToVideo(t.d[st.a]));
        if (!MQ_DESKTOP.matches) closeSheet();
      });
      const sw = el('button', 'toggle stop-toggle');
      sw.type = 'button';
      sw.append(el('span', 'switch'));
      const sync = () => {
        li.classList.toggle('is-off', !!st.off);
        sw.setAttribute('aria-pressed', String(!st.off));
        sw.setAttribute('aria-label', `Megálló mutatása: ${when} ${st.name || 'Megálló'}`);
      };
      sync();
      sw.addEventListener('click', () => { setStopOn(st, !!st.off); sync(); });
      li.append(b, sw);
      list.append(li);
    }
  }

  function syncTzAutoLabel() {
    const auto = (S.track || S.full || {}).tz;
    $('tzSelect').options[0].textContent = auto ? `Automatikus (${tzLabel(auto)})` : 'Automatikus';
  }

  // ---------------------------------------------------------------------------------------------
  // Bottom sheet (< 900 px) / side panel (>= 900 px)
  // ---------------------------------------------------------------------------------------------
  const behindSheet = () => [document.querySelector('.topbar'), $('rideBar'), $('stageArea'), document.querySelector('.transport'), document.querySelector('.actions')];

  function syncPanelMode() {
    const desktop = MQ_DESKTOP.matches;
    const panel = $('panel');
    if (desktop) {
      S.sheetOpen = false;
      panel.classList.remove('is-open');
      $('sheetBackdrop').hidden = true;
      panel.inert = false;
      panel.removeAttribute('role');
      panel.removeAttribute('aria-modal');
      for (const n of behindSheet()) n.inert = false;
    } else {
      panel.inert = !S.sheetOpen;
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
    }
  }

  function openSheet() {
    if (MQ_DESKTOP.matches || S.sheetOpen) return;
    S.sheetOpen = true;
    const panel = $('panel');
    panel.inert = false;
    panel.classList.add('is-open');
    $('sheetBackdrop').hidden = false;
    $('sheetBtn').setAttribute('aria-expanded', 'true');
    for (const n of behindSheet()) n.inert = true;
    requestAnimationFrame(() => $('sheetClose').focus({ preventScroll: true }));
  }

  function closeSheet() {
    if (!S.sheetOpen) return;
    S.sheetOpen = false;
    const panel = $('panel');
    panel.classList.remove('is-open');
    panel.style.transform = '';
    $('sheetBackdrop').hidden = true;
    $('sheetBtn').setAttribute('aria-expanded', 'false');
    for (const n of behindSheet()) n.inert = false;
    if (panel.contains(document.activeElement)) $('sheetBtn').focus({ preventScroll: true });
    panel.inert = true;
  }

  function bindSheetDrag() {
    const head = $('sheetHead');
    const panel = $('panel');
    let startY = 0;
    let dy = 0;
    let active = false;
    head.addEventListener('pointerdown', (e) => {
      if (MQ_DESKTOP.matches || !S.sheetOpen || e.target.closest('button')) return;
      active = true;
      startY = e.clientY;
      dy = 0;
      head.setPointerCapture(e.pointerId);
      panel.classList.add('is-dragging');
    });
    head.addEventListener('pointermove', (e) => {
      if (!active) return;
      dy = Math.max(0, e.clientY - startY);
      panel.style.transform = `translateY(${dy}px)`;
    });
    const end = () => {
      if (!active) return;
      active = false;
      panel.classList.remove('is-dragging');
      panel.style.transform = '';
      if (dy > 80) closeSheet();
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
    head.addEventListener('lostpointercapture', end);
  }

  // ---------------------------------------------------------------------------------------------
  // Dialogs (native <dialog>: modal, inert background; plus a Tab loop inside)
  // ---------------------------------------------------------------------------------------------
  const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select, textarea, video[controls], [tabindex]:not([tabindex="-1"])';

  function focusablesIn(root) {
    return Array.from(root.querySelectorAll(FOCUSABLE)).filter((n) => !n.closest('[hidden]') && n.getClientRects().length);
  }

  function setupDialog(dlg) {
    dlg.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const f = focusablesIn(dlg);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
    dlg.addEventListener('close', () => {
      const back = dlg._opener;
      dlg._opener = null;
      if (back && back.isConnected && !back.closest('[hidden]')) back.focus({ preventScroll: true });
    });
  }

  function openDialog(dlg, opener) {
    dlg._opener = opener || document.activeElement;
    if (!dlg.open) dlg.showModal();
  }

  function bindAbout() {
    const dlg = $('aboutDlg');
    setupDialog(dlg);
    $('aboutVersion').textContent = T3.version ? `Változat: ${T3.version}` : '';
    for (const b of document.querySelectorAll('[data-open-about]')) b.addEventListener('click', () => openDialog(dlg, b));
    for (const b of dlg.querySelectorAll('[data-close]')) b.addEventListener('click', () => dlg.close());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }); // backdrop click
  }

  // ---------------------------------------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------------------------------------
  function setExportState(state) {
    const dlg = $('exportDlg');
    dlg.dataset.state = state;
    for (const n of dlg.querySelectorAll('[data-when]')) n.hidden = !n.dataset.when.split(' ').includes(state);
    $('exTitle').textContent = (state === 'done' ? 'Kész a videó!' : state === 'error' ? 'Nem sikerült a videó' : 'Videó készül') + rideSuffix();
  }

  function sizeExportMedia(fmt) {
    const maxW = Math.min(window.innerWidth - 72, 520);
    const maxH = Math.min(window.innerHeight * 0.44, 460);
    let w = maxW;
    let h = (w * fmt.h) / fmt.w;
    if (h > maxH) {
      h = maxH;
      w = (h * fmt.w) / fmt.h;
    }
    for (const n of [$('exThumb'), $('exVideo')]) {
      n.style.width = Math.round(w) + 'px';
      n.style.height = Math.round(h) + 'px';
    }
  }

  function etaText(sec) {
    if (!(sec > 0) || !Number.isFinite(sec)) return '';
    if (sec < 50) return 'kevesebb mint 1 perc van hátra';
    return `kb. ${Math.max(1, Math.round(sec / 60))} perc van hátra`;
  }

  let lastStatus = '';
  function setExportStatus(text, pct) {
    if (text !== lastStatus) {
      $('exStatus').textContent = text;
      lastStatus = text;
    }
    if (pct != null) {
      $('exBarFill').style.transform = `scaleX(${clamp(pct, 0, 100) / 100})`;
      $('exBar').setAttribute('aria-valuenow', String(Math.round(pct)));
    }
  }

  function onExportProgress(p) {
    if (p.phase === 'prepare') {
      setExportStatus('Térkép előkészítése…', 0);
    } else if (p.phase === 'finish') {
      setExportStatus('Videó összeállítása…', 100);
      runGuard.progress(100);
    } else {
      const pct = p.total > 0 ? Math.min(99, Math.floor((p.frame / p.total) * 100)) : 0;
      const eta = p.frame >= 10 ? etaText(p.etaSec) : '';
      setExportStatus(`Videó készül… ${pct} %` + (eta ? ` · ${eta}` : ''), pct);
      runGuard.progress(pct);
    }
  }

  function releaseResult() {
    const v = $('exVideo');
    v.pause();
    v.removeAttribute('src');
    v.load();
    if (S.result) {
      const { url, downloading } = S.result;
      if (downloading) setTimeout(() => URL.revokeObjectURL(url), 20000); // the browser may only be starting to copy it
      else URL.revokeObjectURL(url);
    }
    S.result = null;
    $('exDownload').setAttribute('href', '#');
  }

  // Smaller videos for phones that ran out of memory (S.light): factor on the output size.
  const LIGHT = [1, 2 / 3, 1 / 2];
  const lightSize = (v) => Math.round((v * LIGHT[S.light]) / 2) * 2;

  /** Phones: only one 3D map at a time. The preview map is closed for the render and reopened with the dialog. */
  async function restoreEditorMap() {
    if (S.map || !S.track || S.exporting) return;
    try {
      await enterEditor();
      rebuild(true);
      setBusy(null);
    } catch (err) {
      setBusy(null);
      showLoadError(err);
    }
  }

  async function startExport({ elevation } = {}) {
    if (S.exporting || mapPromise || !S.director || !S.track) return;
    rebuild(false); // flush any pending debounced change so the export matches what is shown
    S.loadToken++; // the preview may still be waiting for its first tiles: it must not start playing under the render
    setBusy(null);
    setPlaying(false);
    closeSheet();
    releaseResult();

    const dlg = $('exportDlg');
    const fmt = currentFormat();
    const scale = ALLOW_4K && !S.light ? S.settings.scale : 1;
    const outW = lightSize(fmt.w);
    const outH = lightSize(fmt.h);
    $('exMeta').textContent = `${fmt.name} · ${outW * scale}×${outH * scale} · ${secondsLabel(S.settings.duration)}`;
    $('exBgWarn').hidden = true;
    $('exMobileNote').hidden = !IS_MOBILE;
    sizeExportMedia(fmt);
    openDialog(dlg, $('makeBtn'));

    const support = T3.Exporter.supported();
    if (!support.webcodecs && !support.mediarecorder) {
      $('exError').textContent = 'Ez a böngésző nem tud videót készíteni. Nyisd meg Chrome-ban vagy Safariban.';
      setExportState('error');
      $('exRetry').hidden = true;
      $('exErrClose').focus();
      return;
    }

    // Phones: one render at a time across tabs (two at once run the page out of memory, and iOS reloads it).
    S.exporting = true; // claimed before the await: a second tap must not start a parallel render
    const locked = await exportLock.take();
    if (!locked && IS_MOBILE) {
      S.exporting = false;
      $('exError').textContent = 'Egy másik lapon már készül egy videó. Telefonon egyszerre csak egyet készíts: várd meg, amíg az elkészül, aztán koppints az Újra gombra.';
      setExportState('error');
      $('exRetry').hidden = false;
      $('exRetry').focus();
      return;
    }

    setExportState('render');
    lastStatus = '';
    setExportStatus('Térkép előkészítése…', 0);
    $('exCancel').focus();
    const thumb = $('exThumb');
    thumb.textContent = '';

    S.abort = new AbortController();
    if (IS_MOBILE) {
      await runGuard.start('render', {
        files: filesOf(S), name: S.fileLabel, light: S.light, session: currentSession(),
      });
      exitFree();
      if (S.map) S.map.destroy();
      S.map = null;
    }
    const settings = JSON.parse(JSON.stringify(S.settings));
    settings.scale = scale;
    try {
      if (elevation) { // next ride, just opened: its altitude comes from the terrain and may still be loading
        const { signal } = S.abort;
        await Promise.race([elevation, new Promise((r) => {
          setTimeout(r, 15000);
          if (signal.aborted) r();
          else signal.addEventListener('abort', r, { once: true });
        })]);
        if (signal.aborted) throw new DOMException('A videókészítés leállt.', 'AbortError');
        rebuild(true);
      }
      // Snapshot the exporter owns: background DEM filling (T3.fillElevation) sets ele/profile on S.full and changes
      // its stats object in place, which must not show up halfway through the video.
      const track = Object.assign({}, S.track, { stats: Object.assign({}, S.track.stats) });
      const res = await T3.Exporter.run({
        track,
        otherTracks: S.others,
        settings,
        format: { w: outW, h: outH, id: fmt.id },
        lowMemory: IS_MOBILE,
        scale,
        container: thumb,
        onProgress: onExportProgress,
        signal: S.abort.signal,
      });
      runGuard.stage('done'); // the video exists only in memory until it is saved
      showExportResult(res, support);
    } catch (err) {
      runGuard.stage('edit');
      if (err && err.name === 'AbortError') {
        if (dlg.open) dlg.close();
        toast('A videókészítés leállt.', 'info');
      } else {
        $('exError').textContent = userMessage(err);
        setExportState('error');
        $('exRetry').focus();
      }
    } finally {
      exportLock.release();
      S.exporting = false;
      S.abort = null;
      thumb.textContent = '';
      if (!dlg.open) restoreEditorMap(); // cancelled: the dialog is already closed
    }
  }

  /** The video on show is saved: with more rides waiting, the next one can start. */
  function markSaved() {
    if (!S.result) return;
    S.result.saved = true;
    if (!S.merged) S.rides[S.ride].done = true;
    runGuard.stage('edit');
    renderRides();
    offerNext();
  }

  /** Done screen with several rides: "next" appears once this video is saved, because opening the next one drops it. */
  function offerNext() {
    const i = nextRide();
    const saved = !!S.result && S.result.saved; // this very video: the ride may have an older, saved one
    const next = $('exNext');
    next.hidden = i < 0 || !saved;
    $('exNew').hidden = i >= 0;
    if (next.hidden) return;
    next.lastChild.textContent = `Következő videó (${i + 1}/${S.rides.length})`;
    for (const b of [$('exShare'), $('exDownload')]) {
      b.classList.remove('btn-primary');
      b.classList.add('btn-quiet');
    }
    const li = el('li', 'note');
    li.append(icon('i-check'), el('span', null, 'Elmentve. Jöhet a következő videó.'));
    $('exNotes').replaceChildren(li);
    next.focus();
  }

  /** Opens the next ride without its preview (phones keep a single 3D map at a time) and renders its video. */
  function startNextRide() {
    const i = nextRide();
    if (i < 0 || S.exporting) return;
    stashEdits();
    S.loadToken++;
    try {
      commitRoute(prepareRoute({ rides: S.rides, ride: i, merged: false, mergedEdits: S.mergedEdits, light: S.light }));
    } catch (err) {
      $('exError').textContent = userMessage(err);
      setExportState('error');
      $('exRetry').hidden = true;
      return;
    }
    rebuild(true);
    startExport({ elevation: ensureElevation(S.full) });
  }

  /**
   * Cross-tab render lock: a Web Lock, which the browser holds for the life of the render and drops on close or crash,
   * also while the rendering tab sits suspended in the background. Without Web Locks (iOS < 15.4) nothing is blocked.
   */
  function holdLock(name) {
    return new Promise((resolve) => {
      if (!navigator.locks || typeof navigator.locks.request !== 'function') { resolve(() => {}); return; }
      navigator.locks.request(name, { ifAvailable: true }, (lock) => {
        if (!lock) { resolve(null); return undefined; }
        return new Promise((release) => resolve(release));
      }).catch(() => resolve(() => {})); // lock manager unusable: do not block the render
    });
  }
  const exportLock = {
    _release: null,
    /** False when another tab is rendering. */
    async take() {
      this._release = await holdLock('t3-export');
      return !!this._release;
    },
    release() {
      if (this._release) this._release();
      this._release = null;
    },
  };

  /**
   * Crash guard (phones). When the page runs out of memory the phone reloads it without any event, so before each risky
   * step (opening the map, editing, rendering, holding the finished video) a note goes to localStorage and the loaded files to
   * IndexedDB (on this device only). Both are deleted when the step ends or the user leaves. A note found at start whose
   * tab no longer lives means the page was killed: crashPage() explains it and offers a lighter retry.
   */
  const currentSession = () => { stashEdits(); return sessionOf(S); };
  const runGuard = (() => {
    const KEY = 'crashNote';
    const MAX_AGE = 12 * 3600e3;
    const MAX_FILES = 30e6;
    let note = null;
    let release = null;

    let queue = Promise.resolve(); // one after the other: a late delete must not hit the next run's files
    const db = (mode, work) => (queue = queue.then(() => dbRun(mode, work)));

    function dbRun(mode, work) {
      return new Promise((resolve) => {
        const done = (v) => resolve(v === undefined ? null : v);
        setTimeout(done, 2000); // storage may be blocked or stuck: never hold up the app
        try {
          const open = indexedDB.open('t3', 1);
          open.onupgradeneeded = () => open.result.createObjectStore('run');
          open.onerror = () => done();
          open.onsuccess = () => {
            try {
              const tx = open.result.transaction('run', mode);
              const rq = work(tx.objectStore('run'));
              tx.oncomplete = () => { open.result.close(); done(rq.result); };
              tx.onerror = tx.onabort = () => { open.result.close(); done(); };
            } catch (_) { done(); }
          };
        } catch (_) { done(); }
      });
    }
    const save = () => T3.store.set(KEY, note);
    const lockName = (id) => 't3-run-' + id;
    async function alive(id) {
      if (!navigator.locks || !navigator.locks.query) return false;
      try { return ((await navigator.locks.query()).held || []).some((l) => l.name === lockName(id)); } catch (_) { return false; }
    }
    /** Deletes the kept files if they belong to run `id` (another tab may have stored its own since). */
    const dropFiles = (id) => db('readwrite', (st) => {
      const rq = st.get('files');
      rq.onsuccess = () => { if (rq.result && rq.result.id === id) st.delete('files'); };
      return rq;
    });

    return {
      async start(stage, info) {
        this.clear();
        const id = Math.random().toString(36).slice(2);
        const mine = note = { id, at: Date.now(), stage, pct: 0, name: info.name, light: info.light || 0, session: info.session || null, hidden: false, files: false };
        const rel = await holdLock(lockName(id));
        if (note !== mine) { if (rel) rel(); return; }
        release = rel;
        save();
        const files = info.files || [];
        if (files.length && files.reduce((a, f) => a + f.bytes.length, 0) < MAX_FILES) {
          mine.tried = true; // from here on clear() must delete, even if the page leaves before the put is confirmed
          const ok = await db('readwrite', (st) => st.put({ id, files }, 'files'));
          if (note === mine) { note.files = !!ok; save(); }
        }
      },
      progress(pct) {
        if (!note || pct < note.pct + 5 && pct !== 100 || pct === note.pct) return;
        note.pct = pct;
        save();
      },
      stage(stage) {
        if (!note) return;
        note.stage = stage;
        note.session = currentSession();
        save();
      },
      visibility() {
        if (!note) return;
        note.hidden = document.hidden;
        if (note.stage === 'edit') note.session = currentSession();
        save();
      },
      clear() {
        if (!note) return;
        const { id, tried } = note;
        note = null;
        T3.store.set(KEY, undefined);
        if (release) release();
        release = null;
        if (tried) dropFiles(id);
      },
      /**
       * At start: the note of a run that was killed, with its files; null when there is none. Forgets both. Also removes
       * files without a usable note: the delete on pagehide is async and may not finish, and tracks are location data.
       */
      async takeCrash() {
        let n = T3.store.get(KEY, null);
        if (!n || !n.id) n = null;
        // The dead page's lock may linger for a moment after the reload; one that stays is another, living tab.
        for (let i = 0; n && await alive(n.id); i++) {
          if (i >= 6) n = null;
          else await new Promise((r) => setTimeout(r, 400));
        }
        const kept = await db('readonly', (st) => st.get('files'));
        if (kept && !(note && note.id === kept.id) && !(await alive(kept.id))) dropFiles(kept.id);
        if (!n || note) return null; // nothing happened, or the user has already started something new
        T3.store.set(KEY, undefined);
        if (Date.now() - n.at > MAX_AGE) return null;
        n.src = kept && kept.id === n.id ? kept.files : null;
        return n;
      },
    };
  })();

  /** Tells what happened after the phone killed the page, and offers to go on with a smaller video. */
  function crashPage(n) {
    const dlg = $('crashDlg');
    const next = Math.min((n.light || 0) + 1, LIGHT.length - 1);
    const atEnd = (n.light || 0) >= LIGHT.length - 1;
    const idle = n.stage === 'edit'; // nothing was running: phones drop background pages
    $('crashTitle').textContent = idle ? 'Folytatod a túrát?' : n.stage === 'load' ? 'Félbeszakadt a megnyitás' : 'Félbeszakadt a videó';
    const what = idle ? 'A telefon közben bezárta ezt az oldalt, de a túrád megvan.' : n.stage === 'load' ? 'A túra megnyitása közben a telefon újraindította az oldalt.'
      : n.stage === 'done' ? 'A videó elkészült, de mielőtt elmentetted volna, a telefon újraindította az oldalt.'
        : `A videó ${n.pct} %-nál járt, amikor a telefon újraindította az oldalt.`;
    $('crashWhat').textContent = what;
    $('crashFile').textContent = n.name || '';
    $('crashTips').hidden = idle;
    $('crashWhy').textContent = idle ? 'Ez akkor szokott előfordulni, ha hosszabb időre másik appra váltasz.' : n.hidden
      ? 'Valószínűleg azért, mert közben másik appra váltottál, vagy elsötétült a képernyő. Ilyenkor a telefon leállítja a háttérben futó oldalt.'
      : 'Valószínűleg elfogyott a memóriája: a 3D térkép és a videó együtt sokat kér. Nem te rontottál el semmit.';
    $('crashTipLast').hidden = !atEnd;
    const retry = $('crashRetry');
    retry.hidden = !n.src;
    $('crashNoFile').hidden = !!n.src;
    retry.lastChild.textContent = idle ? 'Folytatás' : n.stage === 'load' ? 'Megnyitás újra' : n.hidden ? 'Újra' : 'Újra, könnyebb módban';
    retry.onclick = async () => {
      dlg.close();
      const light = n.hidden || idle || n.stage === 'load' ? n.light || 0 : next;
      const files = n.src.map((f) => new File([f.bytes], f.name));
      const open = await loadFiles(files, n.session, light); // false when the user has picked something else meanwhile
      if (open && !idle && n.stage !== 'load' && S.director) startExport();
    };
    openDialog(dlg, $('pickBtn'));
    (retry.hidden ? $('crashClose') : retry).focus();
  }

  function showExportResult(res, support) {
    const url = URL.createObjectURL(res.blob);
    const file = new File([res.blob], res.fileName, { type: res.mime });
    S.result = { url, file, saved: false, downloading: false };
    const v = $('exVideo');
    v.src = url;
    const a = $('exDownload');
    a.href = url;
    a.download = res.fileName;

    $('exFileName').textContent = res.fileName;
    const mb = res.blob.size / (1024 * 1024);
    $('exFileMeta').textContent = [
      `${T3.fmt.num(mb, mb < 10 ? 1 : 0)} MB`,
      `${res.width}×${res.height}`,
      secondsLabel(Math.round(res.durationSec)),
    ].join(' · ');

    const notes = $('exNotes');
    notes.textContent = '';
    const addNote = (text) => {
      const li = el('li', 'note');
      li.append(icon('i-info'), el('span', null, text));
      notes.append(li);
    };
    // Based on the encoder actually used: WebCodecs can exist and still fail its probe (then MediaRecorder ran).
    const recorder = res.encoderKind ? res.encoderKind === 'mediarecorder' : !support.webcodecs;
    if (!/mp4/i.test(res.mime)) {
      addNote(IS_CHROMIUM
        ? 'A videó most csak WebM formátumban készült el, amit nem minden oldal fogad el. Frissítsd a böngészőt, és próbáld újra.'
        : 'Ez a böngésző csak WebM videót tud készíteni, amit nem minden oldal fogad el. A legjobb eredményhez használj Chrome-ot vagy Safarit.');
    } else if (recorder) {
      addNote(IS_CHROMIUM
        ? 'A videó most csak egyszerűbb minőségben készült el. Frissítsd a böngészőt, és próbáld újra.'
        : 'Ez a böngésző csak egyszerűbb minőségben tud videót készíteni. A legjobb eredményhez használj Chrome-ot.');
    }
    if (res.degradedFrames > 0) {
      addNote(`${res.degradedFrames} képkockán a műholdkép nem töltődött be teljesen (lassú internet). Ha zavar, próbáld újra.`);
    }

    let canShare = false;
    try {
      canShare = !!(navigator.share && navigator.canShare && navigator.canShare({ files: [file] }));
    } catch (_) {
      canShare = false;
    }
    setExportState('done');
    const share = $('exShare');
    share.hidden = !canShare;
    // On a phone the share sheet is the save path (iOS: "Videó mentése" → Photos); a[download] lands in Files, easy to miss.
    const phoneSave = IS_MOBILE && canShare;
    share.classList.toggle('btn-primary', phoneSave);
    share.classList.toggle('btn-quiet', !phoneSave);
    a.classList.toggle('btn-primary', !phoneSave);
    a.classList.toggle('btn-quiet', phoneSave);
    share.lastChild.textContent = phoneSave ? 'Mentés a telefonra' : 'Megosztás';
    if (phoneSave) a.after(share); else share.after(a); // primary button last (right)
    if (phoneSave) {
      addNote(IS_IOS
        ? 'Koppints a „Mentés a telefonra” gombra, majd a „Videó mentése” sorra: a videó a Fotók közé kerül.'
        : 'Koppints a „Mentés a telefonra” gombra, és válaszd ki, hova mentsd vagy kinek küldd.');
    } else if (IS_IOS) {
      addNote('A letöltött videót a Fájlok appban, a Letöltések mappában találod.');
    }
    if (nextRide() >= 0) addNote('Ha elmentetted, itt indíthatod a következő videót.');
    offerNext();
    if ($('exNext').hidden) (phoneSave ? share : a).focus();
  }

  function bindExport() {
    const dlg = $('exportDlg');
    setupDialog(dlg);
    setExportState('render');

    $('makeBtn').addEventListener('click', () => startExport());
    $('exCancel').addEventListener('click', () => { if (S.abort) S.abort.abort(); });
    $('exRetry').addEventListener('click', () => startExport());
    $('exNext').addEventListener('click', startNextRide);
    $('exDownload').addEventListener('click', () => {
      if (S.result) S.result.downloading = true;
      markSaved();
    });
    $('exNew').addEventListener('click', () => dlg.close());
    $('exClose').addEventListener('click', () => dlg.close());
    $('exErrClose').addEventListener('click', () => dlg.close());
    $('exShare').addEventListener('click', async () => {
      if (!S.result) return;
      try {
        await navigator.share({ files: [S.result.file], title: S.track ? S.track.name : 'Túra 3D' });
        markSaved();
      } catch (err) {
        if (!err || err.name !== 'AbortError') toast('A megosztás nem sikerült. Töltsd le a videót, és onnan oszd meg.', 'error');
      }
    });

    // Escape must not throw away a long render by accident: the user cancels with "Mégse".
    dlg.addEventListener('cancel', (e) => { if (S.exporting) e.preventDefault(); });
    dlg.addEventListener('close', () => {
      // A forced close (browsers allow it on repeated Escape) is treated as cancel.
      if (S.exporting && S.abort) S.abort.abort();
      if (!S.exporting) runGuard.stage('edit');
      releaseResult();
      restoreEditorMap();
      $('exRetry').hidden = false;
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && S.exporting) $('exBgWarn').hidden = false;
    });
    window.addEventListener('beforeunload', (e) => {
      if (!S.exporting) return;
      e.preventDefault();
      e.returnValue = '';
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Global input: keyboard, drag-drop, file input
  // ---------------------------------------------------------------------------------------------
  function bindKeyboard() {
    document.addEventListener('keydown', (e) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        if (document.querySelector('dialog[open]')) return; // the dialog closes, not the sheet behind it
        if (S.sheetOpen) {
          e.preventDefault();
          closeSheet();
        }
        return; // open <dialog>s handle Escape themselves
      }
      if (!inEditor() || S.sheetOpen || document.querySelector('dialog[open]')) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const t = e.target;
      if (t && t.closest && t.closest('input,select,textarea,button,a[href],summary,[contenteditable],[role="slider"],.maplibregl-canvas')) return;
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat) togglePlay();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        seekBy(e.key === 'ArrowLeft' ? -0.02 : 0.02);
      }
    });
  }

  function bindDragDrop() {
    const overlay = $('dropOverlay');
    let depth = 0;
    const busy = () => S.exporting || $('exportDlg').open; // a finished video may still be waiting to be saved
    const hasFiles = (e) => !!e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') !== -1;
    const hide = () => {
      depth = 0;
      overlay.hidden = true;
      $('drop').classList.remove('is-over');
    };
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e) || busy()) return;
      e.preventDefault();
      depth += 1;
      overlay.hidden = false;
      $('drop').classList.add('is-over');
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = busy() ? 'none' : 'copy';
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      depth -= 1;
      if (depth <= 0) hide();
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      hide();
      if (busy()) return;
      const files = e.dataTransfer.files;
      if (files && files.length) loadFiles(files);
    });
  }

  function bindFileInput() {
    const input = $('fileInput');
    // iOS greys out .gpx/.kml in the Files picker when an extension list is given.
    if (IS_IOS) input.removeAttribute('accept');
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      input.value = '';
      if (files.length) loadFiles(files);
    });
    $('pickBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      pickFile();
    });
    $('drop').addEventListener('click', (e) => {
      if (!e.target.closest('button')) pickFile();
    });
    $('newFileBtn').addEventListener('click', pickFile);
    $('sampleBtn').addEventListener('click', loadSample);
  }

  function devSourceLoader() {
    const src = new URLSearchParams(location.search).get('src');
    if (!src) return false;
    if (!/^https?:$/.test(location.protocol)) {
      toast('A ?src= csak webszerverről megnyitva működik.', 'error');
      return false;
    }
    const url = new URL(src, location.href);
    const name = decodeURIComponent(url.pathname.split('/').pop() || '') || 'utvonal.gpx';
    loading(async (token) => {
      setBusy('Fájl letöltése…');
      const res = await fetch(url.href);
      if (!res.ok) throw new T3.UserError(`Nem sikerült letölteni a fájlt (${res.status}).`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (token === S.loadToken) await openFiles([{ name, bytes }], token);
    });
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------------------------
  // Esri key stopped working (expired / monthly quota): maps already switched to the free layer.
  T3.bus.on('imagery', () => {
    if (bg) $('bgAttrib').textContent = T3.ATTRIBUTION.sat;
    toast('A részletes műholdkép most nem érhető el, ezért egy szabad, kevésbé éles műholdképre váltottunk.', 'info');
    requestRender();
  });

  function boot() {
    S.settings = loadSettings();
    applyAccent();
    buildPanel();
    bindAbout();
    bindExport();
    bindKeyboard();
    bindDragDrop();
    bindFileInput();
    bindScrubber();
    bindTrimHandle($('trimA'), 0);
    bindTrimHandle($('trimB'), 1);
    bindSheetDrag();
    setupDialog($('crashDlg'));
    $('crashClose').addEventListener('click', () => $('crashDlg').close());
    // Leaving on purpose (reload, close) is not a crash; a page killed for memory gets no pagehide.
    window.addEventListener('pagehide', () => runGuard.clear());
    document.addEventListener('visibilitychange', () => runGuard.visibility());
    runGuard.takeCrash().then((n) => { if (n && !inEditor()) crashPage(n); });

    $('playBtn').addEventListener('click', togglePlay);
    $('followBtn').addEventListener('click', exitFree);
    $('sheetBtn').addEventListener('click', openSheet);
    $('sheetClose').addEventListener('click', closeSheet);
    $('sheetBackdrop').addEventListener('click', closeSheet);
    MQ_DESKTOP.addEventListener('change', () => {
      syncPanelMode();
      layoutStage();
    });

    const ro = new ResizeObserver(() => {
      layoutStage();
      sizeScrub();
    });
    ro.observe($('stageArea'));
    ro.observe($('scrub'));

    // The HUD canvas does not trigger web-font loads by itself; load both families (incl. ő/ű/ș subsets).
    if (document.fonts && document.fonts.load) {
      const sample = 'Aa0őűșț';
      Promise.all([
        document.fonts.load('500 16px "Barlow"', sample),
        document.fonts.load('600 16px "Barlow Semi Condensed"', sample),
        document.fonts.load('700 16px "Barlow Semi Condensed"', sample),
      ]).then(() => {
        requestRender();
        drawScrub();
      }, () => {
        // Fallback fonts are used; nothing else to do.
      });
    }

    if (!devSourceLoader()) startBgMap();
  }

  T3.ui = {
    toast,
    loadFile,
    loadFiles,
    loadBytes,
    loadSample,
    play: () => setPlaying(true),
    pause: () => setPlaying(false),
    seek: seekTo,
    /** Debug aid (console): live UI state. */
    get state() { return S; },
  };

  boot();
})();
