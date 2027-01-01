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
    if (m.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  };
  const origin = `http://localhost:${PORT}`;
  await send('Browser.grantPermissions', { origin, permissions: ['geolocation'] });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => send(m, p, s);
  await S('Runtime.enable'); await S('Page.enable');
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
  check('stored location is rounded', await evalJS(`(async()=>{const l=await new Promise(r=>{const q=indexedDB.open("sky-score");q.onsuccess=()=>{const g=q.result.transaction("kv").objectStore("kv").get("loc");g.onsuccess=()=>r(g.result)}});return l.lat===${LOC.lat}&&l.lon===${LOC.lon}})()`));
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

  await evalJS('document.getElementById("btn-settings").click()');
  await sleep(200);
  await shot('5-settings');
  await evalJS('document.getElementById("settings-back").click()');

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
