// End-to-end check: static server + headless Edge over CDP, iPhone-sized viewport, mocked location.
// Run: node test/e2e.js [outDir]   (uses live Open-Meteo / NWS data for the rounded test location)
const http = require('http'), fs = require('fs'), path = require('path'), { spawn, execSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || path.join(ROOT, 'test', 'out');
const PORT = 8765, CDP = 9333;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const LOC = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/location.json'), 'utf8')); // local, untracked
const TEST_LOC = { latitude: LOC.lat, longitude: LOC.lon, accuracy: 50 };
fs.mkdirSync(OUT, { recursive: true });

const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html'));
  if (!p.startsWith(ROOT) || !fs.existsSync(p)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
}).listen(PORT);

// Leftover debug-port Edge would keep the port and stale storage.
try { execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='msedge.exe'\\" | Where-Object { $_.CommandLine -match 'remote-debugging-port=${CDP}' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"`); } catch {}
const profile = fs.mkdtempSync(path.join(require('os').tmpdir(), 'skyscore-edge-'));
const edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws, id = 0; const pending = new Map(); const logs = [];
function send(method, params = {}, sessionId) {
  return new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
}

(async () => {
  let ver;
  for (let k = 0; k < 40; k++) { try { ver = await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json(); break; } catch { await sleep(250); } }
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
    if (m.method === 'Runtime.consoleAPICalled') logs.push(m.params.type + ': ' + m.params.args.map(a => a.value ?? a.description).join(' '));
    // Serve the saved orbit data instead of calling CelesTrak, which blocks addresses that download too often.
    if (m.method === 'Fetch.requestPaused') send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
      body: Buffer.from(fs.readFileSync(path.join(__dirname, 'fixtures/iss_dec31.tle'))).toString('base64') }, m.sessionId).catch(() => {});
    if (m.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  };
  const origin = `http://localhost:${PORT}`;
  await send('Browser.grantPermissions', { origin, permissions: ['geolocation'] });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => send(m, p, s);
  await S('Runtime.enable'); await S('Page.enable');
  await S('Fetch.enable', { patterns: [{ urlPattern: '*celestrak.org*' }] });
  await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await S('Emulation.setGeolocationOverride', TEST_LOC);
  const evalJS = async expr => (await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
  const shot = async (name, full) => {
    let clip;
    if (full) { const h = await evalJS('Math.max(document.body.scrollHeight, document.querySelector(".sheet.open")?.scrollHeight || 0)'); clip = { x: 0, y: 0, width: 390, height: h, scale: 1 }; }
    const r = await S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!full, clip });
    fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.data, 'base64'));
  };
  const waitFor = async (expr, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await evalJS(expr)) return true; await sleep(300); } return false; };

  let fail = 0; const check = (n, c, d) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (d ? '  — ' + d : '')); if (!c) fail++; };

  await S('Page.navigate', { url: origin + '/' });
  check('welcome screen', await waitFor('!!document.getElementById("btn-locate")'));
  await shot('1-welcome');
  await evalJS('document.getElementById("btn-locate").click()');
  check('tiles rendered after location', await waitFor('document.querySelectorAll(".tile").length === 2', 45000));
  const tiles = await evalJS('[...document.querySelectorAll(".tile")].map(t => t.innerText.replace(/\\n+/g, " | "))');
  console.log('  tiles:', JSON.stringify(tiles));
  check('strip has 48 hours x 2 rows', (await evalJS('document.querySelectorAll(".strip .cell").length')) === 96, String(await evalJS('document.querySelectorAll(".strip .cell").length')));
  check('targets list rendered', (await evalJS('document.querySelectorAll(".trow").length')) === 8);
  check('stored location is rounded', await evalJS(`(async()=>{const l=await new Promise(r=>{const q=indexedDB.open("sky-score");q.onsuccess=()=>{const g=q.result.transaction("kv").objectStore("kv").get("places");g.onsuccess=()=>r(g.result[0])}});return l.name==="Home"&&l.lat===${LOC.lat}&&l.lon===${LOC.lon}})()`));
  await shot('2-home', true);

  await evalJS('document.querySelector(".tile").click()');
  check('detail opens from tile', await waitFor('document.getElementById("detail").classList.contains("open") && document.querySelectorAll(".factor").length === 7'));
  await shot('3-detail-eyepiece', true);
  await evalJS('document.querySelector("#detail [data-m=camera]").click()');
  await sleep(200);
  check('camera tab shows', await evalJS('document.querySelector("#detail .seg .on").dataset.m === "camera"'));
  await shot('4-detail-camera', true);
  // The detail sheet scrolls internally; capture its lower part too.
  await evalJS('document.getElementById("detail").scrollTop = 99999');
  await sleep(200);
  await shot('4b-detail-bottom');
  check('NWS station block present', await evalJS('document.querySelectorAll("#detail .obs").length > 0'), 'obs ' + await evalJS('document.querySelectorAll("#detail .obs").length'));
  await evalJS('document.getElementById("detail-back").click()');

  await evalJS('document.querySelectorAll(".strip .cell")[30].click()');
  check('detail opens from strip hour', await waitFor('document.getElementById("detail").classList.contains("open")'));
  await evalJS('document.getElementById("detail-back").click()');

  // ISS card: live CelesTrak orbit data → passes computed after render.
  const issReady = await waitFor('(() => { const h = [...document.querySelectorAll(".card h2")].find(x => /ISS passes/i.test(x.innerText)); return h && !/Loading|Calculating/.test(h.parentElement.innerText); })()', 20000);
  const iss = await evalJS('(() => { const h = [...document.querySelectorAll(".card h2")].find(x => /ISS passes/i.test(x.innerText)); if (!h) return { rows: 0, text: "no ISS card; headings: " + [...document.querySelectorAll(".card h2")].map(x => x.innerText).join(" | ") + "; SkyISS " + typeof window.SkyISS + "; satellite " + typeof window.satellite }; const c = h.parentElement; return { rows: c.querySelectorAll(".irow").length, text: c.innerText.slice(0, 300) }; })()');
  check('ISS card shows passes', issReady && (iss.rows > 0 || /No good passes/.test(iss.text)), JSON.stringify(iss));
  await evalJS('(() => { const c = [...document.querySelectorAll(".card h2")].find(x => /ISS passes/i.test(x.innerText)); c && c.scrollIntoView(); })()');
  await shot('8-iss-card');
  // Empty list or an error must show the diagnostics line (to debug phone-only failures), then recover.
  const diag = await evalJS('(() => { const keep = state.iss; state.iss = Object.assign({}, keep, { passes: [], raw: 0, error: "TypeError: test" }); render(); const t = [...document.querySelectorAll(".card")].find(c => /ISS passes/i.test(c.innerText)).innerText; state.iss = keep; render(); return t; })()');
  check('ISS diagnostics line when empty', /Diagnostics: TypeError: test · computed 0 passes/.test(diag), diag.split(String.fromCharCode(10)).pop().slice(0, 160));
  if (iss.rows > 0) {
    await evalJS('document.querySelector(".irow").click()');
    check('ISS detail opens', await waitFor('document.getElementById("detail").classList.contains("open") && /Where to look/i.test(document.getElementById("detail-body").innerText)'));
    await shot('9-iss-detail-eyes');
    console.log('  live pass:', JSON.stringify(await evalJS('(() => { const p = state.iss.passes[state.detail.iss]; return { start: new Date(p.start.ms).toString().slice(0,24), maxAlt: +p.max.alt.toFixed(1), dur: p.durationS, mag: +p.mag.toFixed(2), eyes: p.rating.eyes.factors.map(f => f.label + " " + f.value + " x" + f.factor.toFixed(2)), cam: p.rating.camera.factors.map(f => f.label + " " + f.value + " x" + f.factor.toFixed(2)), epoch: new Date(state.iss.epochMs).toISOString() }; })()')));
    await evalJS('document.querySelector("[data-im=camera]").click()');
    check('ISS camera tab with tracking info', await waitFor('/tracking app/i.test(document.getElementById("detail-body").innerText)'));
    await shot('9b-iss-detail-camera', true);
    await evalJS('document.getElementById("detail-back").click()');
  }

  await evalJS('document.getElementById("btn-settings").click()');
  await sleep(200);
  await shot('5-settings');
  await evalJS('document.getElementById("settings-back").click()');

  // Trend arrows: fake an older baseline (some hours 1 lower → ▲, some 1 higher → ▼, a star and the night
  // score changed), reload, and check arrows render. Then refresh: identical data must keep the arrows.
  const idb = `const idb=(m,f)=>new Promise(r=>{const q=indexedDB.open("sky-score");q.onsuccess=()=>{const t=q.result.transaction("kv",m);const x=f(t.objectStore("kv"));t.oncomplete=()=>r(x&&x.result)}});`;
  const made = await evalJS(`(async()=>{${idb}
    const snap=await idb("readonly",s=>s.get("snap:"+state.loc.id)); const b=JSON.parse(JSON.stringify(snap)); b.at=snap.at-3600e3;
    const ts=Object.keys(b.hours).map(Number).sort((a,c)=>a-c).filter(t=>t>=Date.now()/1000-3600);
    ts.filter(t=>b.hours[t].e>=2).slice(0,3).forEach(t=>b.hours[t].e=b.hours[t].e-1); ts.filter(t=>b.hours[t].c<=9).slice(3,6).forEach(t=>b.hours[t].c=b.hours[t].c+1); /* keep fake baseline within 1–10 */
    b.stars.Saturn=(b.stars.Saturn+1)%4; b.night.eyepiece=b.night.eyepiece+1;
    await idb("readwrite",s=>s.put(b,"base:"+state.loc.id)); return ts.length})()`);
  await S('Page.reload', {});
  check('tiles after reload with baseline', await waitFor('document.querySelectorAll(".tile").length === 2', 15000), 'hours in baseline ' + made);
  const arrows = await evalJS('({up:document.querySelectorAll(".strip .tr.up").length, dn:document.querySelectorAll(".strip .tr.dn").length, tile:document.querySelectorAll(".tile .ttrend").length, star:document.querySelectorAll(".trow .ttrend").length, legend:/changed since/.test(document.querySelector(".strip-legend").innerText)})');
  check('strip arrows up/down', arrows.up === 3 && arrows.dn === 3, JSON.stringify(arrows));
  check('tile + star + legend trend', arrows.tile === 1 && arrows.star === 1 && arrows.legend, JSON.stringify(arrows));
  await shot('7-trends', true);
  const before = await evalJS(`(async()=>{${idb} const sn=await idb("readonly",s=>s.get("snap:"+state.loc.id)); const b=await idb("readonly",s=>s.get("base:"+state.loc.id)); return {snapAt:sn.at, fakeAt:b.at}})()`);
  // Slow the network so the refresh takes a few seconds, like a cold Open-Meteo request on the phone.
  await S('Network.enable'); await S('Network.emulateNetworkConditions', { offline: false, latency: 2500, downloadThroughput: -1, uploadThroughput: -1 });
  await evalJS('document.getElementById("btn-refresh").click()');
  check('counter shows while updating', await waitFor('/Updating… \\d+ s/.test(document.getElementById("top-sub").innerText)', 5000));
  const counterText = await evalJS('document.getElementById("top-sub").innerText'); console.log('  counter:', counterText);
  await waitFor('/Updated/.test(document.getElementById("top-sub").innerText)', 60000);
  await S('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  // Unchanged live data → the fake baseline must be kept (6 arrows still shown).
  // Changed live data (new model run) → the baseline must move to the previous snapshot.
  const after = await evalJS(`(async()=>{${idb} const b=await idb("readonly",s=>s.get("base:"+state.loc.id)); return {baseAt:b.at, n:document.querySelectorAll(".strip .tr").length}})()`);
  const kept = after.baseAt === before.fakeAt, moved = after.baseAt === before.snapAt;
  check('baseline rule after refresh', (kept && after.n === 6) || moved, (kept ? 'data unchanged, baseline kept' : moved ? 'data changed, baseline moved to previous update' : 'unexpected') + ' ' + JSON.stringify(after));

  // Saved places: add a second place by coordinates (public NYC placeholder), switch, rename, delete.
  await evalJS('document.getElementById("btn-settings").click()'); await sleep(200);
  await evalJS('(() => { const v = (id, x) => { const e = document.getElementById(id); e.value = x; }; v("set-name", "Test Site"); v("set-lat", "40.71"); v("set-lon", "-74.01"); document.getElementById("set-manual").click(); })()');
  check('second place loads', await waitFor('document.querySelectorAll(".places button").length === 2 && /Test Site: 40.71/.test(document.querySelector(".foot") ? document.querySelector(".foot").innerText : "")', 60000));
  await shot('10-two-places');
  const t0 = Date.now();
  await evalJS('document.querySelector("[data-place]:not(.on)").click()');
  check('switch back to Home is instant from saved data', await waitFor('/Home: /.test(document.querySelector(".foot") ? document.querySelector(".foot").innerText : "") && document.querySelectorAll(".tile").length === 2', 3000), (Date.now() - t0) + ' ms');
  check('Home arrows survive the switch', (await evalJS('document.querySelectorAll(".strip .tr").length')) > 0);
  await evalJS('document.getElementById("btn-settings").click()'); await sleep(200);
  await evalJS('(() => { const e = document.querySelectorAll("[data-rename]")[1]; e.value = "Cousin"; e.dispatchEvent(new Event("change")); })()'); await sleep(300);
  check('rename updates the switcher', await evalJS('[...document.querySelectorAll(".places button")].some(b => /Cousin/.test(b.innerText))'));
  await shot('11-settings-places', true);
  await evalJS('window.confirm = () => true; document.querySelectorAll("[data-delplace]")[1].click()'); await sleep(500);
  await evalJS('document.getElementById("settings-back").click()');
  check('delete leaves one place and hides the switcher', await evalJS('document.querySelectorAll(".places button").length === 0 && /Home: /.test(document.querySelector(".foot").innerText)'));

  // Upgrade from v4: a single "loc" with unsuffixed keys must become the place "Home" with its forecast kept.
  await evalJS(`(async()=>{${idb}
    const id=state.loc.id; const d=await idb("readonly",s=>s.get("lastData:"+id)); const sn=await idb("readonly",s=>s.get("snap:"+id));
    await idb("readwrite",s=>{s.put({lat:${LOC.lat},lon:${LOC.lon},src:"gps"},"loc"); s.put(d,"lastData"); s.put(sn,"snap"); s.delete("places"); s.delete("placeId"); s.delete("lastData:"+id); s.delete("snap:"+id); s.delete("base:"+id); return s.get("loc")})})()`);
  await S('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await S('Page.reload', {});
  check('v4 data migrates to a Home place (offline, no refetch)', await waitFor('document.querySelectorAll(".tile").length === 2 && /Home: /.test(document.querySelector(".foot").innerText)', 15000));
  const mig = await evalJS(`(async()=>{${idb} return {places: await idb("readonly",s=>s.get("places")), old: await idb("readonly",s=>s.get("lastData")), loc: await idb("readonly",s=>s.get("loc"))}})()`);
  check('old keys removed after migration', mig.places.length === 1 && mig.places[0].id === 'p1' && !mig.old && !mig.loc, JSON.stringify(mig.places));
  await S('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

  // Offline reload: cached forecast should still render (service worker + IndexedDB).
  await sleep(1500);
  await S('Network.enable'); await S('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await S('Page.reload', {});
  check('offline reload still shows scores', await waitFor('document.querySelectorAll(".tile").length === 2', 15000));
  await shot('6-offline');

  const errs = logs.filter(l => /EXCEPTION|error/i.test(l));
  check('no page exceptions', errs.length === 0, errs.join(' || '));
  console.log(fail ? `\n${fail} FAILED` : '\nALL PASSED');
  ws.close(); edge.kill(); server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); try { edge.kill(); } catch {} server.close(); process.exit(1); });
