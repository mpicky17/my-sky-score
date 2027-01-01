// ISS pass test: compare iss.js (satellite.js SGP4) with an independent skyfield prediction from the same TLE.
// Run: node test/iss.test.js   (add --list to print every pass with ratings)
const fs = require('fs'), path = require('path'), vm = require('vm');
const S = require('../score.js'), ISS = require('../iss.js');
// Location, TLE and expected passes stay on this PC only (gitignored): pass times reveal the user's area.
const F = p => path.join(__dirname, 'fixtures', p);
const LOC = JSON.parse(fs.readFileSync(F('location.json'), 'utf8'));
const expected = JSON.parse(fs.readFileSync(F('iss_expected.json'), 'utf8')).passes;

const ctx = { window: {} }; ctx.self = ctx.window; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../vendor/astronomy.browser.min.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../vendor/satellite.min.js'), 'utf8'), ctx);
const Astronomy = ctx.window.Astronomy, satellite = ctx.satellite || ctx.window.satellite;

const tle = ISS.parseTLE(fs.readFileSync(F('iss_dec31.tle'), 'utf8'));
const startMs = Date.UTC(2027, 0, 1, 6, 0); // Jan 1 00:00 CST
const passes = ISS.predictPasses({ satellite, Astronomy, tle, lat: LOC.lat, lon: LOC.lon, elevM: LOC.elevM, startMs, days: 15 });
const cst = ms => new Date(ms - 6 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

let fail = 0;
function check(name, cond, detail) { console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? '  — ' + detail : '')); if (!cond) fail++; }

check('TLE parsed', tle.l1.startsWith('1 25544') && tle.epochMs > Date.UTC(2026, 11, 25), new Date(tle.epochMs).toISOString());

// Every skyfield pass should be found: start within 2 min, max height within 3°.
let matched = 0;
for (const e of expected) {
  const eMs = Date.parse(e.start.replace(' ', 'T') + ':00-06:00');
  const p = passes.find(p => Math.abs(p.start.ms - eMs) < 3 * 60e3);
  const ok = p && Math.abs(p.max.alt - e.maxAlt) <= 3;
  if (ok) matched++;
  else console.log('  miss', e.start, e.maxAlt + '°', p ? `got ${cst(p.start.ms)} ${p.max.alt.toFixed(0)}°` : 'not found');
}
check('all skyfield passes found (time ±2 min, height ±3°)', matched === expected.length, `${matched}/${expected.length}`);
// No large extra passes (small edge cases near the darkness limit are OK).
const extra = passes.filter(p => !expected.some(e => Math.abs(Date.parse(e.start.replace(' ', 'T') + ':00-06:00') - p.start.ms) < 3 * 60e3));
check('no unexpected passes above 20°', !extra.some(p => p.max.alt > 20), extra.map(p => cst(p.start.ms) + ' ' + p.max.alt.toFixed(0) + '°').join(', ') || 'none');

// Ratings (no cloud data): the 88° pass is best for eyes but not for an alt-az camera; 50–55° passes are better for the camera.
const rate = p => ISS.ratePass(p, null, S);
const byAlt = a => passes.find(p => Math.abs(p.max.alt - a) <= 3);
const p88 = byAlt(88), p55 = byAlt(55), p15 = passes.find(p => p.max.alt < 18);
if (p88 && p55 && p15) {
  const r88 = rate(p88), r55 = rate(p55), r15 = rate(p15);
  check('overhead pass: eyes 3★', r88.eyes.stars === 3, `eyes ${r88.eyes.value.toFixed(2)}`);
  check('55° pass beats overhead pass for the camera', r55.camera.value > r88.camera.value, `55°: ${r55.camera.value.toFixed(2)}, 88°: ${r88.camera.value.toFixed(2)}`);
  check('low pass: camera 0★, eyes ≤ 1★', r15.camera.stars === 0 && r15.eyes.stars <= 1, `cam ${r15.camera.stars} eyes ${r15.eyes.stars}`);
  check('overhead pass is large and fast', p88.sizeArcsec > 50 && p88.peakSpeed > 0.8, `${p88.sizeArcsec.toFixed(0)}″, ${p88.peakSpeed.toFixed(2)}°/s`);
  check('bright overhead pass', p88.mag < -2.5, 'mag ' + p88.mag.toFixed(1));
} else check('test passes present', false);

if (process.argv.includes('--list')) for (const p of passes) {
  const r = rate(p);
  console.log(cst(p.start.ms), `max ${p.max.alt.toFixed(0)}° az ${p.start.az.toFixed(0)}→${p.end.az.toFixed(0)}`, `${(p.durationS / 60).toFixed(1)} min`,
    `mag ${p.mag.toFixed(1)}`, `${p.sizeArcsec.toFixed(0)}″ ${p.peakSpeed.toFixed(2)}°/s >30° ${p.above30S.toFixed(0)}s`,
    `eyes ${r.eyes.stars}★ cam ${r.camera.stars}★`, p.fadesIntoShadow ? 'fades' : '', p.emergesFromShadow ? 'emerges' : '');
}

console.log(fail ? `\n${fail} FAILED` : '\nALL PASSED');
process.exit(fail ? 1 : 0);
