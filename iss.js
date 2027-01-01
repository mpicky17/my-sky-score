// iss.js — ISS visible-pass prediction and eyes/camera ratings (pure functions, no DOM).
// Needs: satellite.js (SGP4), astronomy-engine (Sun position), and SkyScore (hourly cloud/seeing + helpers).
// Used by index.html (window.SkyISS) and test/iss.test.js (module.exports).
(function (root) {
  'use strict';
  const D2R = Math.PI / 180, R2D = 180 / Math.PI, RE = 6378.137;

  const ISS_W = {
    minAlt: 10,               // passes count from 10° up (trees/houses block lower)
    darkSunAlt: -6,           // observer sky dark enough to see a sunlit ISS
    stdMag: -1.8,             // ISS brightness at 1000 km, full phase function (approx.)
    spanM: 109,               // ISS truss span, metres → apparent size
    eyes: {
      alt: [[10, 0.15], [25, 0.45], [45, 0.75], [70, 1.0]],
      mag: [[-3.5, 1.0], [-2, 0.9], [-1, 0.75], [0, 0.55], [1, 0.4]],
      dur: [[30, 0.4], [120, 0.8], [240, 1.0]],
    },
    camera: {
      // Bigger when high, but near the zenith an alt-az mount must spin its base very fast ("keyhole").
      alt: [[15, 0], [25, 0.3], [40, 0.8], [55, 1.0], [75, 1.0], [82, 0.7], [90, 0.45]],
      size: [[15, 0.3], [30, 0.6], [45, 0.9], [55, 1.0]],       // arcsec at closest approach
      above30: [[0, 0], [60, 0.5], [120, 0.85], [180, 1.0]],    // seconds above 30° while visible
    },
    stars: [0.7, 0.45, 0.2],
  };

  function parseTLE(text) {
    const lines = String(text).split(/\r?\n/).map(l => l.trimEnd()).filter(Boolean);
    const i = lines.findIndex(l => l.startsWith('1 '));
    if (i < 0 || !lines[i + 1] || !lines[i + 1].startsWith('2 ')) throw new Error('Bad orbit data');
    const l1 = lines[i], l2 = lines[i + 1];
    // Epoch: YYDDD.DDDDDDDD in columns 19–32 of line 1.
    const yy = +l1.slice(18, 20), doy = parseFloat(l1.slice(20, 32));
    const epochMs = Date.UTC(yy < 57 ? 2000 + yy : 1900 + yy, 0, 1) + (doy - 1) * 864e5;
    return { name: i > 0 ? lines[i - 1].trim() : 'ISS', l1, l2, epochMs };
  }

  // Look angles and positions at time ms.
  function makeLook(sat, satrec, obsGd) {
    const obsEcf = sat.geodeticToEcf(obsGd);
    return ms => {
      // Numeric date parts, not a Date object: satellite.js's instanceof check fails across JS realms (tests).
      const d = new Date(ms);
      const parts = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds() + d.getUTCMilliseconds() / 1000];
      const pv = sat.propagate(satrec, ...parts);
      if (!pv || !pv.position) return null;
      const gmst = sat.gstime(sat.jday(...parts));
      const ecf = sat.eciToEcf(pv.position, gmst);
      const la = sat.ecfToLookAngles(obsGd, ecf);
      return { ms, alt: la.elevation * R2D, az: la.azimuth * R2D, range: la.rangeSat, eci: pv.position, obsEci: sat.ecfToEci(obsEcf, gmst) };
    };
  }

  function sunInfo(Astronomy, obs, ms) {
    const t = new Astronomy.AstroTime((ms - Date.UTC(2000, 0, 1, 12)) / 864e5);
    const eq = Astronomy.Equator('Sun', t, obs, true, true);
    const hz = Astronomy.Horizon(t, obs, eq.ra, eq.dec, 'normal');
    const v = Astronomy.GeoVector('Sun', t, true);
    const n = Math.hypot(v.x, v.y, v.z);
    return { alt: hz.altitude, dir: { x: v.x / n, y: v.y / n, z: v.z / n } }; // J2000 ≈ TEME here (<0.5°)
  }
  // Cylindrical Earth shadow.
  function sunlit(r, s) {
    const proj = r.x * s.x + r.y * s.y + r.z * s.z;
    if (proj > 0) return true;
    const px = r.x - proj * s.x, py = r.y - proj * s.y, pz = r.z - proj * s.z;
    return Math.hypot(px, py, pz) > RE;
  }
  function magnitude(p, s) {
    const ox = p.obsEci.x - p.eci.x, oy = p.obsEci.y - p.eci.y, oz = p.obsEci.z - p.eci.z;
    const on = Math.hypot(ox, oy, oz);
    const cosb = (ox * s.x + oy * s.y + oz * s.z) / on;
    const b = Math.acos(Math.max(-1, Math.min(1, cosb))); // phase angle at the ISS
    const F = (Math.sin(b) + (Math.PI - b) * Math.cos(b)) / Math.PI;
    return ISS_W.stdMag + 5 * Math.log10(p.range / 1000) - 2.5 * Math.log10(Math.max(F, 1e-3));
  }
  const angBetween = (a, b) => { // degrees between two look directions
    const v = x => [Math.cos(x.alt * D2R) * Math.sin(x.az * D2R), Math.cos(x.alt * D2R) * Math.cos(x.az * D2R), Math.sin(x.alt * D2R)];
    const p = v(a), q = v(b);
    return Math.acos(Math.max(-1, Math.min(1, p[0] * q[0] + p[1] * q[1] + p[2] * q[2]))) * R2D;
  };

  // Predict visible passes between startMs and startMs + days.
  function predictPasses(opts) {
    const { satellite: sat, Astronomy, tle, lat, lon, elevM = 0, startMs, days = 10 } = opts;
    const satrec = sat.twoline2satrec(tle.l1, tle.l2);
    const look = makeLook(sat, satrec, { latitude: lat * D2R, longitude: lon * D2R, height: elevM / 1000 });
    const obs = new Astronomy.Observer(lat, lon, elevM);
    const endMs = startMs + days * 864e5, step = 20e3, passes = [];
    const above = ms => { const p = look(ms); return p && p.alt >= ISS_W.minAlt; };
    const edge = (a, b, risingAtB) => { // bisection to 1 s
      while (b - a > 1000) { const m = (a + b) / 2; if (above(m) === risingAtB) b = m; else a = m; }
      return risingAtB ? b : a;
    };
    let prevUp = above(startMs), t = startMs, riseMs = prevUp ? startMs : null;
    for (t = startMs + step; t <= endMs; t += step) {
      const up = above(t);
      if (up && !prevUp) riseMs = edge(t - step, t, true);
      if (!up && prevUp && riseMs != null) {
        const setMs = edge(t - step, t, false);
        const p = analysePass(look, Astronomy, obs, riseMs, setMs);
        if (p) passes.push(p);
        riseMs = null;
      }
      prevUp = up;
    }
    return passes;
  }

  function analysePass(look, Astronomy, obs, riseMs, setMs) {
    const mid = (riseMs + setMs) / 2;
    const sMid = sunInfo(Astronomy, obs, mid);
    if (sMid.alt > 0) return null; // daylight: not visible
    const samples = [];
    for (let ms = riseMs; ms <= setMs; ms += 2000) {
      const p = look(ms); if (!p) continue;
      p.lit = sunlit(p.eci, sMid.dir);
      samples.push(p);
    }
    // Observer darkness per sample (Sun moves ~0.25°/min; check the ends precisely).
    const sunA = sunInfo(Astronomy, obs, riseMs).alt, sunB = sunInfo(Astronomy, obs, setMs).alt;
    for (const p of samples) { const f = (p.ms - riseMs) / Math.max(1, setMs - riseMs); p.sunAlt = sunA + (sunB - sunA) * f; p.vis = p.lit && p.sunAlt < ISS_W.darkSunAlt; }
    const vis = samples.filter(p => p.vis);
    if (!vis.length) return null;
    const first = vis[0], last = vis[vis.length - 1];
    const top = vis.reduce((a, b) => (b.alt > a.alt ? b : a));
    const brightest = vis.reduce((a, b) => (magnitude(b, sMid.dir) < magnitude(a, sMid.dir) ? b : a));
    let peakSpeed = 0, above30 = 0;
    for (let i = 1; i < vis.length; i++) {
      const dt = (vis[i].ms - vis[i - 1].ms) / 1000;
      if (dt > 2.5) continue;
      peakSpeed = Math.max(peakSpeed, angBetween(vis[i - 1], vis[i]) / dt);
      if (vis[i].alt >= 30) above30 += dt;
    }
    return {
      riseMs, setMs,
      start: { ms: first.ms, alt: first.alt, az: first.az },
      max: { ms: top.ms, alt: top.alt, az: top.az, range: top.range },
      end: { ms: last.ms, alt: last.alt, az: last.az },
      durationS: (last.ms - first.ms) / 1000,
      fadesIntoShadow: samples.some(p => p.ms > last.ms && !p.lit && p.alt >= ISS_W.minAlt),
      emergesFromShadow: samples.some(p => p.ms < first.ms && !p.lit && p.alt >= ISS_W.minAlt),
      mag: magnitude(brightest, sMid.dir),
      sizeArcsec: ISS_W.spanM / (top.range * 1000) * 206265,
      peakSpeed, above30S: above30,
    };
  }

  // Ratings: eyes and camera, 0–1 plus 0–3 stars, using the hourly forecast when the pass is within it.
  function ratePass(pass, hours, S) {
    const U = S.util, W = ISS_W, SW = S.WEIGHTS;
    const hourTs = Math.floor(pass.max.ms / 1000 / 3600) * 3600;
    const hr = hours ? hours.find(h => h.ts === hourTs) : null;
    const out = { hour: hr || null, eyes: { factors: [] }, camera: { factors: [] } };
    const blocks = hr ? hr.models.map(m => m.block).filter(v => v != null) : [];
    const sorted = blocks.slice().sort((a, b) => a - b);
    const q = p => { if (!sorted.length) return null; const pos = (sorted.length - 1) * p, lo = Math.floor(pos), hi = Math.ceil(pos); return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo); };

    // Eyes
    const e = out.eyes.factors;
    e.push({ label: 'Height', value: Math.round(pass.max.alt) + '°', factor: U.piecewise(pass.max.alt, W.eyes.alt), note: pass.max.alt >= 70 ? 'Nearly overhead' : pass.max.alt < 25 ? 'Low: trees and houses may block it' : '' });
    e.push({ label: 'Brightness', value: 'mag ' + pass.mag.toFixed(1), factor: Math.sqrt(U.piecewise(pass.mag, W.eyes.mag)), note: pass.mag <= -2.5 ? 'Very bright' : pass.mag >= 0 ? 'Fairly faint' : '' });
    e.push({ label: 'Length', value: (pass.durationS / 60).toFixed(1) + ' min', factor: Math.sqrt(U.piecewise(pass.durationS, W.eyes.dur)), note: pass.fadesIntoShadow ? 'Fades into Earth’s shadow partway' : '' });
    // Camera
    const c = out.camera.factors;
    c.push({ label: 'Height', value: Math.round(pass.max.alt) + '°', factor: U.piecewise(pass.max.alt, W.camera.alt),
      note: pass.max.alt >= 80 ? 'Near the zenith: an alt-az mount can’t keep up ("keyhole")' : pass.max.alt < 35 ? 'Low: small, and through more air' : 'Good height for tracking' });
    c.push({ label: 'Apparent size', value: Math.round(pass.sizeArcsec) + '″', factor: U.piecewise(pass.sizeArcsec, W.camera.size), note: 'Jupiter is about 40–47″' });
    c.push({ label: 'Time above 30°', value: Math.round(pass.above30S) + ' s', factor: U.piecewise(pass.above30S, W.camera.above30), note: `Peak speed ${pass.peakSpeed.toFixed(1)}°/s` });

    if (hr) {
      const ce = q(0.5), cc = q(SW.cloudQuantile.camera);
      e.push({ label: 'Cloud', value: Math.round(ce * 100) + '% blocking', factor: Math.pow(1 - ce, 1.2), note: 'Forecast for ' + new Date(hourTs * 1000).toLocaleTimeString([], { hour: 'numeric' }) });
      c.push({ label: 'Cloud', value: Math.round(cc * 100) + '% blocking', factor: Math.pow(1 - cc, SW.cloudExponent.camera), note: 'Pessimistic blend of models' });
      const see = (hr.jet250 == null ? 1 : U.ramp(hr.jet250, SW.jet250)) * (hr.w500 == null ? 1 : U.ramp(hr.w500, SW.wind500));
      c.push({ label: 'Seeing', value: hr.jet250 == null ? '—' : Math.round(hr.jet250) + ' mph jet', factor: see, note: '' });
      c.push({ label: 'Wind shake', value: hr.gust == null ? '—' : Math.round(hr.gust) + ' mph gusts', factor: hr.gust == null ? 1 : U.ramp(hr.gust, SW.gust.camera), note: '' });
    }
    for (const k of ['eyes', 'camera']) {
      const f = out[k].factors.reduce((p, x) => p * x.factor, 1);
      out[k].value = f;
      out[k].stars = f >= W.stars[0] ? 3 : f >= W.stars[1] ? 2 : f >= W.stars[2] ? 1 : 0;
    }
    out.cloudKnown = !!hr;
    out.clouded = !!hr && q(0.5) >= 0.75;
    return out;
  }

  const api = { ISS_W, parseTLE, predictPasses, ratePass };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SkyISS = api;
})(typeof self !== 'undefined' ? self : this);
