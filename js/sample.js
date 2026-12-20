// Túra 3D — sample.js: a built-in, synthetic demo ride (no real user data).
//
// A ~10 km horse ride: from the car park on the crater rim of Lake Sfânta Ana (Szent Anna-tó) down to the lake shore,
// around the lake, back up the rim and out to the Mohoș peat bog (Mohos-tőzegláp), with a 12-minute rest there and a
// canter on the way back. The path is a hand-placed polyline densified with Catmull-Rom splines, sampled every 2 s
// with small deterministic GPS noise. Elevation is modelled (lake 946 m, rim ~1050–1100 m, bog ~1050 m).
//
// Contract notes:
// - build() returns a fresh RawFile every call (same content: fully deterministic, seeded noise).
// - Timestamps start 2025-06-14 08:30 Romania summer time (05:30 UTC).
(function () {
  'use strict';
  const T3 = (globalThis.T3 = globalThis.T3 || {});

  // [lon, lat, target speed km/h for the leg that starts here]
  const ANCHORS = [
    [25.8936, 46.1302, 5.5], // Parkoló (rim, north-east)
    [25.8921, 46.1294, 5.0],
    [25.8907, 46.1286, 4.5], // path down the inner slope
    [25.88942, 46.12897, 5.5], // north shore path (≈30 m outside the real shoreline, OSM)
    [25.88766, 46.12887, 6.0],
    [25.88643, 46.12828, 6.0],
    [25.88556, 46.12775, 6.0],
    [25.88441, 46.12720, 6.0], // west shore
    [25.88348, 46.12615, 6.0],
    [25.88387, 46.12489, 6.0],
    [25.88515, 46.12385, 6.5], // south shore
    [25.88709, 46.12366, 6.5],
    [25.88886, 46.12400, 6.5],
    [25.88986, 46.12499, 6.0], // east shore
    [25.89048, 46.12591, 6.0],
    [25.89002, 46.12684, 5.0],
    [25.88998, 46.12778, 4.5],
    [25.8909, 46.1276, 4.0], // climbing back to the rim
    [25.8925, 46.1289, 4.0],
    [25.8945, 46.1305, 5.5], // rim, heading north-east
    [25.8968, 46.1318, 6.0],
    [25.8990, 46.1330, 6.5],
    [25.9008, 46.1343, 6.5], // forest road
    [25.9022, 46.1356, 6.0],
    [25.9035, 46.1367, 5.0],
    [25.9041, 46.1373, 0.0], // Mohos-tőzegláp: rest
    [25.9050, 46.1380, 5.0],
    [25.9046, 46.1391, 5.0], // short loop around the bog edge
    [25.9028, 46.1393, 5.5],
    [25.9014, 46.1384, 12.5], // canter back along the meadow
    [25.8999, 46.1368, 13.0],
    [25.8984, 46.1352, 12.0],
    [25.8968, 46.1336, 7.0],
    [25.8954, 46.1320, 5.5],
    [25.8940, 46.1306, 4.5],
    [25.8936, 46.1302, 0.0], // back at the car park
  ];

  const LAKE = { lon: 25.8874, lat: 46.1266 };
  const BOG = { lon: 25.9041, lat: 46.1373 };

  // Tiny seeded PRNG (mulberry32) so the demo is identical on every run.
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function catmull(p0, p1, p2, p3, t) {
    const t2 = t * t;
    const t3 = t2 * t;
    return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
  }

  function metres(lat1, lon1, lat2, lon2) {
    const R = 6371008.8;
    const r = Math.PI / 180;
    const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
      Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // Modelled terrain height: a crater bowl around the lake, a gentle plateau toward the bog.
  function elevation(lon, lat) {
    const dLake = metres(lat, lon, LAKE.lat, LAKE.lon);
    const dBog = metres(lat, lon, BOG.lat, BOG.lon);
    const bowl = 946 + 150 * (1 - Math.exp(-((Math.max(0, dLake - 330) / 420) ** 2)));
    const plateau = 1050 + 12 * Math.sin(dBog / 180);
    const w = Math.min(1, Math.max(0, (dLake - 700) / 900));
    return bowl * (1 - w) + plateau * w;
  }

  function build() {
    const rand = rng(20250614);
    // Dense spline path with the speed of the leg it belongs to.
    const dense = [];
    const n = ANCHORS.length;
    for (let i = 0; i < n - 1; i++) {
      const p0 = ANCHORS[Math.max(0, i - 1)];
      const p1 = ANCHORS[i];
      const p2 = ANCHORS[i + 1];
      const p3 = ANCHORS[Math.min(n - 1, i + 2)];
      const steps = 40;
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        dense.push({ lon: catmull(p0[0], p1[0], p2[0], p3[0], t), lat: catmull(p0[1], p1[1], p2[1], p3[1], t), kmh: p1[2], leg: i });
      }
    }
    dense.push({ lon: ANCHORS[n - 1][0], lat: ANCHORS[n - 1][1], kmh: 0, leg: n - 1 });

    const REST_LEG = 21; // the Mohos anchor
    const points = [];
    let t = Date.UTC(2025, 5, 14, 5, 30, 0); // 08:30 in Romania (EEST)
    let i = 0;
    let carry = 0; // metres already travelled into dense segment i
    let rested = false;
    const push = (lon, lat) => {
      const jitter = 2.5 / 111320; // ~2.5 m GPS noise
      const nl = lat + (rand() - 0.5) * 2 * jitter;
      const no = lon + ((rand() - 0.5) * 2 * jitter) / Math.cos((lat * Math.PI) / 180);
      points.push({ lon: no, lat: nl, ele: elevation(lon, lat) + (rand() - 0.5) * 3, t });
    };
    push(dense[0].lon, dense[0].lat);

    while (i < dense.length - 1) {
      const a = dense[i];
      const b = dense[i + 1];
      if (a.leg === REST_LEG && !rested) {
        rested = true;
        // 12-minute rest at the bog: the horse stands, the GPS keeps logging and wanders a little.
        for (let k = 0; k < 360; k++) {
          t += 2000;
          push(a.lon, a.lat);
        }
      }
      const kmh = a.kmh > 0 ? a.kmh : 4.5;
      const speed = (kmh / 3.6) * (0.85 + rand() * 0.3); // m/s, a little variation
      let step = speed * 2; // metres per 2 s sample
      let segLen = metres(a.lat, a.lon, b.lat, b.lon);
      // Walk along dense segments until this sample's distance is used up.
      while (step > 0 && i < dense.length - 1) {
        const left = segLen - carry;
        if (step < left) {
          carry += step;
          step = 0;
        } else {
          step -= left;
          carry = 0;
          i++;
          if (i < dense.length - 1) segLen = metres(dense[i].lat, dense[i].lon, dense[i + 1].lat, dense[i + 1].lon);
          if (i < dense.length - 1 && dense[i].leg === REST_LEG && dense[i - 1].leg !== REST_LEG) break;
        }
      }
      if (i >= dense.length - 1) {
        t += 2000;
        push(dense[dense.length - 1].lon, dense[dense.length - 1].lat);
        break;
      }
      const c = dense[i];
      const d = dense[i + 1];
      const len = metres(c.lat, c.lon, d.lat, d.lon) || 1;
      const f = carry / len;
      t += 2000;
      push(c.lon + (d.lon - c.lon) * f, c.lat + (d.lat - c.lat) * f);
    }

    return {
      name: 'Kör a Szent Anna-tó körül',
      tracks: [{ name: 'Kör a Szent Anna-tó körül', color: null, segments: [points] }],
      wpts: [
        { name: 'Szent Anna-tó', lon: 25.8875, lat: 46.1265 },
        { name: 'Mohos-tőzegláp', lon: 25.9041, lat: 46.1373 },
        { name: 'Parkoló', lon: 25.8936, lat: 46.1302 },
      ],
      warnings: [],
    };
  }

  T3.sample = { name: 'Minta: kör a Szent Anna-tó körül', build };
})();
