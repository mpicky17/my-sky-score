// Scoring test against real Open-Meteo historical forecasts (Dec 27 – Jan 1, 2026/27).
// Run: node test/score.test.js   (add --table to print every night hour)
const fs = require('fs'), path = require('path'), vm = require('vm');
const S = require('../score.js');
// Fixtures and the test location stay on this PC only (gitignored) — they reveal the user's area.
const LOC = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/location.json'), 'utf8'));

// Load the vendored browser build of astronomy-engine.
const ctx = { window: {} }; ctx.self = ctx.window; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../vendor/astronomy.browser.min.js'), 'utf8'), ctx);
const Astronomy = ctx.window.Astronomy;

const om = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/hist_dec27_jan1.json'), 'utf8'));
// Test location: rounded coordinates from the local, untracked fixtures/location.json.
const hours = S.scoreAll(S.addAstro(S.buildHours(om, null), Astronomy, LOC.lat, LOC.lon, LOC.elevM));

const local = ts => { const d = new Date((ts - 6 * 3600) * 1000); return d.toISOString().slice(5, 16).replace('T', ' '); }; // CST
const at = s => hours.find(h => local(h.ts) === s);
const tsOf = s => at(s).ts;

if (process.argv.includes('--table')) {
  for (const h of hours) {
    if (h.sunAlt > -6) continue;
    const e = h.eyepiece, c = h.camera;
    console.log(local(h.ts), 'eye', String(e.score).padStart(2), 'cam', String(c.score).padStart(2), e.confidence.padEnd(6),
      e.factors.map(f => f.key.slice(0, 5) + ' ' + f.factor.toFixed(2)).join(' | '), '|', e.bestTarget);
  }
}

let fail = 0;
function check(name, cond, detail) { console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? '  — ' + detail : '')); if (!cond) fail++; }

// Dec 30 (clear night, Jupiter session): green for both at the 11 PM session.
{
  const h = at('12-30 23:00');
  check('Dec 30 11 PM eyepiece green', h.eyepiece.color === 'green', 'score ' + h.eyepiece.score);
  // Keeper Jupiter recordings were made 11:37 PM–12:19 AM; seeing was only "average" (jet ~75 mph),
  // and ICON/GEM/NBM forecast stray low cloud (HRRR: fog) that never appeared. An honest camera score for
  // that *forecast* is borderline yellow; the early evening (clear, Saturn up high) should reach 6.
  const camLate = Math.max(at('12-30 23:00').camera.score, at('12-31 00:00').camera.score);
  check('Dec 30 11 PM–midnight camera at least yellow 5', camLate >= 5, 'best ' + camLate);
  check('Dec 30 evening camera reaches 6', S.nightSummary(hours, tsOf('12-30 17:00'), 'camera').score >= 6,
    'night ' + S.nightSummary(hours, tsOf('12-30 17:00'), 'camera').score);
  const n = S.nightSummary(hours, tsOf('12-30 17:00'), 'eyepiece');
  check('Dec 30 night eyepiece >= 7', n.score >= 7, 'night ' + n.score + ' at ' + local(n.startTs));
}
// Dec 27 (clear early, Saturn session): eyepiece green, camera not better than eyepiece.
{
  const h = at('12-27 19:00');
  check('Dec 27 7 PM eyepiece green', h.eyepiece.color === 'green', 'score ' + h.eyepiece.score);
  check('Dec 27 7 PM camera <= eyepiece', h.camera.score <= h.eyepiece.score, `cam ${h.camera.score} vs eye ${h.eyepiece.score}`);
}
// Dec 31 party: 6 PM was marginal (one nearby station "mostly clear" at 6:20 PM, another cloudy) → at most yellow;
// 7–11 PM was overcast everywhere → red.
{
  check('Dec 31 6 PM at most low yellow', at('12-31 18:00').eyepiece.score <= 4, 'score ' + at('12-31 18:00').eyepiece.score);
  const party = ['12-31 19:00', '12-31 20:00', '12-31 21:00', '12-31 22:00', '12-31 23:00'].map(at);
  const maxEye = Math.max(...party.map(h => h.eyepiece.score));
  check('Dec 31 7–11 PM red (eyepiece)', maxEye <= 3, 'max ' + maxEye);
  // Next good hour from 7:46 PM should be the 3–4 AM clearing.
  const ng = S.nextGood(hours, tsOf('12-31 19:00') + 46 * 60, 'eyepiece', 6);
  check('Dec 31 next 6+ hour is 3–4 AM Jan 1', ng && ['01-01 03:00', '01-01 04:00'].includes(local(ng.ts)), ng ? local(ng.ts) + ' score ' + ng.eyepiece.score : 'none');
}

console.log(fail ? `\n${fail} FAILED` : '\nALL PASSED');
process.exit(fail ? 1 : 0);
