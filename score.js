// score.js — Sky Score scoring engine (pure functions, no DOM).
// Used by index.html (window.SkyScore) and by test/score.test.js (module.exports).
// All tunable numbers live in WEIGHTS so calibration never touches the logic.
(function (root) {
  'use strict';

  const WEIGHTS = {
    // How much each cloud layer blocks a planet (thin cirrus lets bright planets through).
    layerBlock: { low: 1.0, mid: 0.8, high: 0.35 },
    // Models that only report total cloud (NBM, NWS): assume a typical layer mix.
    totalOnlyBlock: 0.85,
    // If a model's total exceeds its largest layer by more than this, its layers are incomplete.
    layerGap: 25,
    // Blend of models: eyepiece uses the median (robust to one wrong model),
    // camera uses a pessimistic quantile (needs steadier, longer gaps).
    cloudQuantile: { eyepiece: 0.5, camera: 0.6 },
    cloudExponent: { eyepiece: 1.2, camera: 1.4 },
    // Model disagreement (max - min blocking) → confidence.
    spreadMedium: 0.3, spreadLow: 0.5,
    confidencePenalty: { High: 1.0, Medium: 0.97, Low: 0.92 },
    // Seeing proxy (upper winds, mph). Factor falls linearly from `from` to `to`, losing up to `loss`.
    jet250: { from: 50, to: 140, loss: 0.5 },
    wind500: { from: 30, to: 90, loss: 0.3 },
    wind850: { from: 15, to: 50, loss: 0.3 },
    seeingExponent: { eyepiece: 0.3, camera: 1.0 },
    // Surface gusts shake the tube at high power.
    gust: { eyepiece: { from: 15, to: 40, loss: 0.4 }, camera: { from: 12, to: 32, loss: 0.6 } },
    // Transparency.
    // Cold clear nights often run 85–95% RH with good planet views, so humidity is a mild factor.
    humidity: { from: 85, to: 100, loss: 0.15 },
    precip: { from: 20, to: 80, loss: 0.9 },
    visibilityGood: 5000, // metres
    // Cold: battery and motor trouble showed up in the 20s °F.
    cold: { eyepiece: { from: 25, to: 5, loss: 0.3 }, camera: { from: 25, to: 5, loss: 0.4 } },
    dewSpreadF: 3, dewPenalty: { eyepiece: 0.98, camera: 0.96 },
    // Darkness: sun altitude (deg) → factor.
    dark: {
      eyepiece: [[-6, 1.0], [0, 0.6]],             // planets fine in civil twilight
      camera: [[-12, 1.0], [-6, 0.85], [0, 0.5]],  // camera wants nautical dark
    },
    // Target altitude (deg) → factor, piecewise linear.
    alt: {
      eyepiece: [[5, 0], [15, 0.7], [30, 1.0]],
      camera: [[10, 0], [15, 0.1], [25, 0.75], [40, 1.0]],
    },
    colors: { green: 7, yellow: 4 },
  };

  // Targets that count toward the score (bright, worthwhile in an 8" scope).
  const SCORE_TARGETS = ['Moon', 'Venus', 'Mars', 'Jupiter', 'Saturn'];
  // Extra targets listed in "What's up" but not counted in the score.
  const LIST_TARGETS = ['Moon', 'Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune'];

  const MODELS = [
    { id: 'ncep_hrrr_conus', name: 'HRRR' },
    { id: 'ecmwf_ifs025', name: 'ECMWF' },
    { id: 'gfs_seamless', name: 'GFS' },
    { id: 'gem_seamless', name: 'GEM' },
    { id: 'icon_seamless', name: 'ICON' },
    { id: 'ncep_nbm_conus', name: 'NBM' },
  ];

  const HOURLY_VARS = [
    'cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high',
    'temperature_2m', 'dew_point_2m', 'relative_humidity_2m', 'wind_gusts_10m',
    'precipitation_probability', 'visibility',
    'wind_speed_250hPa', 'wind_speed_500hPa', 'wind_speed_850hPa',
  ];

  // ---------- small helpers ----------
  const clamp01 = x => Math.max(0, Math.min(1, x));
  const ramp = (v, p) => 1 - p.loss * clamp01((v - p.from) / (p.to - p.from)); // works for falling `to` too
  function piecewise(x, pts) {
    if (x <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (x <= pts[i][0]) {
        const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
        return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
      }
    }
    return pts[pts.length - 1][1];
  }
  // Darkness table is listed from dark to bright; beyond the last point it is daytime (0).
  function darkFactor(sunAlt, pts) {
    if (sunAlt <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (sunAlt <= pts[i][0]) {
        const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
        return y0 + (y1 - y0) * (sunAlt - x0) / (x1 - x0);
      }
    }
    return 0;
  }
  function quantile(arr, q) {
    const a = arr.filter(v => v != null && !Number.isNaN(v)).sort((x, y) => x - y);
    if (!a.length) return null;
    const pos = (a.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
    return a[lo] + (a[hi] - a[lo]) * (pos - lo);
  }
  const median = a => quantile(a, 0.5);

  // Fraction of the sky (0–1) that blocks a planet, from one model's layers.
  function blocking(m) {
    const W = WEIGHTS.layerBlock;
    if (m.low != null && m.mid != null && m.high != null) {
      const clear = (1 - W.low * m.low / 100) * (1 - W.mid * m.mid / 100) * (1 - W.high * m.high / 100);
      const layerBlock = clamp01(1 - clear);
      // GEM sometimes reports a total far above any of its layers (e.g. 97% total, 49/0/0 layers), so the
      // layer breakdown is missing cloud. Only then fall back to the total. A total that matches its
      // layers (e.g. ECMWF 100% all-cirrus) keeps the layer weighting, so thin cirrus still counts lightly.
      if (m.total != null && m.total - Math.max(m.low, m.mid, m.high) > WEIGHTS.layerGap) {
        return Math.max(layerBlock, clamp01(WEIGHTS.totalOnlyBlock * m.total / 100));
      }
      return layerBlock;
    }
    if (m.total != null) return clamp01(WEIGHTS.totalOnlyBlock * m.total / 100);
    return null;
  }

  // ---------- build per-hour records from Open-Meteo (+ optional NWS sky cover) ----------
  // om: Open-Meteo JSON requested with timeformat=unixtime (or ISO + utc_offset_seconds).
  // nwsSky: optional map { epochSeconds: percent }.
  function buildHours(om, nwsSky) {
    const h = om.hourly;
    const times = h.time.map(t => typeof t === 'number' ? t : Math.round((Date.parse(t + 'Z') / 1000) - (om.utc_offset_seconds || 0)));
    const get = (v, m, i) => { const a = h[v + '_' + m]; return a ? a[i] : undefined; };
    return times.map((ts, i) => {
      const hrrrHas = get('cloud_cover', 'ncep_hrrr_conus', i) != null;
      const models = [];
      for (const M of MODELS) {
        // gfs_seamless repeats HRRR while HRRR has data — don't count it twice.
        if (M.id === 'gfs_seamless' && hrrrHas) continue;
        const total = get('cloud_cover', M.id, i);
        if (total == null) continue;
        const rec = {
          id: M.id, name: M.name, total,
          low: get('cloud_cover_low', M.id, i), mid: get('cloud_cover_mid', M.id, i), high: get('cloud_cover_high', M.id, i),
        };
        rec.block = blocking(rec);
        models.push(rec);
      }
      if (nwsSky && nwsSky[ts] != null) {
        const rec = { id: 'nws', name: 'NWS', total: nwsSky[ts], low: null, mid: null, high: null };
        rec.block = blocking(rec);
        models.push(rec);
      }
      // Weather variables: median across models that report them.
      const med = v => median(MODELS.filter(M => !(M.id === 'gfs_seamless' && hrrrHas)).map(M => get(v, M.id, i)));
      return {
        ts, models,
        tempF: med('temperature_2m'), dewF: med('dew_point_2m'), rh: med('relative_humidity_2m'),
        gust: med('wind_gusts_10m'), precip: med('precipitation_probability'), vis: med('visibility'),
        jet250: med('wind_speed_250hPa'), w500: med('wind_speed_500hPa'), w850: med('wind_speed_850hPa'),
      };
    });
  }

  // ---------- astronomy (Astronomy = astronomy-engine object, injected) ----------
  function addAstro(hours, Astronomy, lat, lon, elevM) {
    const obs = new Astronomy.Observer(lat, lon, elevM || 0);
    for (const hr of hours) {
      // Days since J2000 (2000-01-01 12:00 UTC); a plain number avoids cross-realm Date checks.
      const t = new Astronomy.AstroTime((hr.ts * 1000 - Date.UTC(2000, 0, 1, 12)) / 864e5);
      const altOf = b => {
        const eq = Astronomy.Equator(b, t, obs, true, true);
        return Astronomy.Horizon(t, obs, eq.ra, eq.dec, 'normal');
      };
      hr.sunAlt = altOf('Sun').altitude;
      hr.targets = {};
      for (const b of LIST_TARGETS) { const hz = altOf(b); hr.targets[b] = { alt: hz.altitude, az: hz.azimuth }; }
      const mp = Astronomy.MoonPhase(t); // 0 new, 90 first quarter, 180 full
      hr.moonIllum = Math.round((1 - Math.cos(mp * Math.PI / 180)) / 2 * 100);
    }
    return hours;
  }

  // ---------- scoring ----------
  const fmt = (v, d = 0) => v == null ? '—' : Number(v).toFixed(d);

  function scoreHour(hr, mode) {
    const W = WEIGHTS, f = [];
    // Cloud
    const blocks = hr.models.map(m => m.block).filter(v => v != null);
    const c = blocks.length ? quantile(blocks, W.cloudQuantile[mode]) : 0.5;
    const spread = blocks.length > 1 ? Math.max(...blocks) - Math.min(...blocks) : 1;
    const conf = spread >= W.spreadLow ? 'Low' : spread >= W.spreadMedium ? 'Medium' : 'High';
    const cloudF = Math.pow(1 - c, W.cloudExponent[mode]);
    const worst = hr.models.slice().sort((a, b) => (b.block || 0) - (a.block || 0))[0];
    f.push({
      key: 'cloud', label: 'Cloud', factor: cloudF,
      value: Math.round(c * 100) + '% blocking',
      note: (mode === 'camera' ? 'Pessimistic blend of ' : 'Median of ') + blocks.length + ' models' +
        (worst && worst.block > 0.5 ? ` · ${worst.name} worst (${worst.total}% total${worst.low != null ? `, low ${worst.low}%` : ''})` : ''),
    });
    f.push({ key: 'confidence', label: 'Model agreement', factor: W.confidencePenalty[conf], value: conf, note: `Models differ by ${Math.round(spread * 100)} pts` });

    // Seeing
    const s250 = hr.jet250 == null ? 1 : ramp(hr.jet250, W.jet250);
    const s500 = hr.w500 == null ? 1 : ramp(hr.w500, W.wind500);
    const s850 = hr.w850 == null ? 1 : ramp(hr.w850, W.wind850);
    const seeingRaw = s250 * s500 * s850;
    const seeingF = Math.pow(seeingRaw, W.seeingExponent[mode]);
    const seeingWord = seeingRaw >= 0.85 ? 'steady' : seeingRaw >= 0.7 ? 'average' : 'turbulent';
    f.push({ key: 'seeing', label: 'Seeing (upper winds)', factor: seeingF, value: seeingWord,
      note: `Jet ${fmt(hr.jet250)} mph · 500 hPa ${fmt(hr.w500)} · 850 hPa ${fmt(hr.w850)}` + (mode === 'camera' ? ' · weighs heavily for imaging' : '') });

    // Gusts
    const gustF = hr.gust == null ? 1 : ramp(hr.gust, W.gust[mode]);
    f.push({ key: 'wind', label: 'Wind shake', factor: gustF, value: fmt(hr.gust) + ' mph gusts', note: gustF < 0.9 ? 'Tube may shake at high power' : 'OK' });

    // Transparency
    const t1 = hr.rh == null ? 1 : ramp(hr.rh, W.humidity);
    const t2 = hr.precip == null ? 1 : ramp(hr.precip, W.precip);
    // Only 1–2 models forecast visibility and their fog calls are noisy, so it is a minor factor.
    const t3 = hr.vis == null ? 1 : 0.85 + 0.15 * Math.min(1, hr.vis / W.visibilityGood);
    const transF = t1 * t2 * t3;
    f.push({ key: 'transparency', label: 'Transparency', factor: transF, value: `RH ${fmt(hr.rh)}%`,
      note: `Precip chance ${fmt(hr.precip)}%` + (hr.vis != null ? ` · visibility ${fmt(hr.vis / 1609, 1)} mi` : '') });

    // Cold and dew
    const coldF = hr.tempF == null ? 1 : ramp(hr.tempF, W.cold[mode]);
    const dewRisk = hr.tempF != null && hr.dewF != null && hr.tempF - hr.dewF <= W.dewSpreadF;
    const dewF = dewRisk ? W.dewPenalty[mode] : 1;
    f.push({ key: 'cold', label: 'Cold & dew', factor: coldF * dewF, value: `${fmt(hr.tempF)}°F, dew pt ${fmt(hr.dewF)}°F`,
      note: [coldF < 1 ? 'Below 25°F: battery/motor risk, use AC' : null, dewRisk ? (hr.tempF <= 32 ? 'Frost likely: dew shield on' : 'Dew likely: dew shield on') : null].filter(Boolean).join(' · ') || 'OK' });

    // Darkness + target
    const darkF = hr.sunAlt == null ? 1 : darkFactor(hr.sunAlt, W.dark[mode]);
    let best = null, bestF = 0;
    if (hr.targets) {
      for (const b of SCORE_TARGETS) {
        const tf = piecewise(hr.targets[b].alt, W.alt[mode]);
        if (tf > bestF) { bestF = tf; best = b; }
      }
    } else { bestF = 1; }
    const sunWord = hr.sunAlt == null ? '' : hr.sunAlt > 0 ? 'daylight' : hr.sunAlt > -6 ? 'civil twilight' : hr.sunAlt > -12 ? 'nautical twilight' : 'dark';
    f.push({ key: 'target', label: 'Target & darkness', factor: darkF * bestF,
      value: best ? `${best} ${Math.round(hr.targets[best].alt)}°` : 'nothing up',
      note: `Sky: ${sunWord}` + (mode === 'camera' ? ' · camera wants targets above ~30°' : '') });

    const product = f.reduce((p, x) => p * x.factor, 1);
    const score = Math.max(1, Math.min(10, Math.round(1 + 9 * product)));
    return { score, color: colorOf(score), factors: f, confidence: conf, bestTarget: best, cloudBlock: c };
  }

  function colorOf(s) { return s >= WEIGHTS.colors.green ? 'green' : s >= WEIGHTS.colors.yellow ? 'yellow' : 'red'; }

  function scoreAll(hours) {
    for (const hr of hours) { hr.eyepiece = scoreHour(hr, 'eyepiece'); hr.camera = scoreHour(hr, 'camera'); }
    return hours;
  }

  // Night window: hours with sun below -6° in the night that contains `nowTs` (or the next one).
  function nightHours(hours, nowTs) {
    const startHour = nowTs - (nowTs % 3600);
    const fut = hours.filter(h => h.ts >= startHour);
    let i = fut.findIndex(h => h.sunAlt < -6);
    if (i < 0) return [];
    const out = [];
    for (; i < fut.length && fut[i].sunAlt < -6; i++) out.push(fut[i]);
    return out;
  }

  // Best 2-hour average of the mode's score within the night.
  function nightSummary(hours, nowTs, mode) {
    const n = nightHours(hours, nowTs);
    if (!n.length) return null;
    let bestAvg = -1, bestI = 0;
    for (let i = 0; i < n.length; i++) {
      const a = n[i][mode].score, b = n[i + 1] ? n[i + 1][mode].score : a;
      const avg = (a + b) / 2;
      if (avg > bestAvg) { bestAvg = avg; bestI = i; }
    }
    const score = Math.round(bestAvg);
    return { score, color: colorOf(score), startTs: n[bestI].ts, endTs: (n[bestI + 1] || n[bestI]).ts + 3600, bestHour: n[bestI][mode].score >= (n[bestI + 1] ? n[bestI + 1][mode].score : 0) ? n[bestI] : n[bestI + 1], night: n };
  }

  function nextGood(hours, nowTs, mode, threshold) {
    const startHour = nowTs - (nowTs % 3600);
    return hours.find(h => h.ts >= startHour && h[mode].score >= threshold) || null;
  }

  // Per-target rating over the night: best of (altitude × cloud) using the target's haze tolerance.
  function targetRatings(hours, nowTs) {
    const n = nightHours(hours, nowTs);
    const res = [];
    for (const b of LIST_TARGETS) {
      let best = null;
      for (const hr of n) {
        const alt = hr.targets[b].alt;
        if (alt < 10) continue;
        // The Moon shrugs off thin cloud; faint Uranus/Neptune need clearer sky.
        const hazeMult = b === 'Moon' ? 0.5 : (b === 'Uranus' || b === 'Neptune') ? 1.3 : 1;
        const blocks = hr.models.map(m => clamp01(m.block * (m.high != null && m.high > 50 && m.low < 20 && m.mid < 20 ? hazeMult : 1)));
        const c = median(blocks) ?? 0.5;
        const v = piecewise(alt, WEIGHTS.alt.eyepiece) * Math.pow(1 - c, 1.2);
        if (!best || v > best.v) best = { v, ts: hr.ts, alt };
      }
      const upAny = n.some(hr => hr.targets[b].alt >= 10);
      const stars = !upAny ? 0 : !best ? 0 : best.v >= 0.7 ? 3 : best.v >= 0.45 ? 2 : best.v >= 0.2 ? 1 : 0;
      res.push({ body: b, up: upAny, stars, bestTs: best ? best.ts : null, bestAlt: best ? best.alt : null,
        clouded: upAny && stars === 0, moonIllum: b === 'Moon' && n[0] ? n[0].moonIllum : null });
    }
    return res;
  }

  const api = { WEIGHTS, MODELS, HOURLY_VARS, SCORE_TARGETS, LIST_TARGETS, blocking, quantile, buildHours, addAstro,
    scoreHour, scoreAll, nightHours, nightSummary, nextGood, targetRatings, colorOf,
    util: { clamp01, ramp, piecewise, median } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SkyScore = api;
})(typeof self !== 'undefined' ? self : this);
