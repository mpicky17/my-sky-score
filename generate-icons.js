// generate-icons.js
// Generates icon-192.png and icon-512.png using only Node.js built-ins.
// Run once with: node generate-icons.js
// Produces a night-navy icon with a ringed planet and a few stars (antialiased by supersampling).

const fs   = require('fs');
const zlib = require('zlib');

function generateIcon(size) {
  const bg = [0x0b, 0x15, 0x30], planet = [0xe8, 0xc9, 0x8f], band = [0xb9, 0x85, 0x4a], ring = [0x93, 0xc5, 0xfd], star = [0xee, 0xf2, 0xff];
  const pixels = new Uint8Array(size * size * 4);
  const SS = 4; // supersampling
  const cx = 0.5, cy = 0.52, R = 0.24;
  const tilt = -0.35, cosT = Math.cos(tilt), sinT = Math.sin(tilt);
  const stars = [[0.18, 0.2, 0.012], [0.8, 0.16, 0.01], [0.86, 0.72, 0.012], [0.14, 0.78, 0.009], [0.3, 0.1, 0.007]];
  function colorAt(u, v) {
    // ring coordinates (rotated, flattened ellipse)
    const dx = u - cx, dy = v - cy;
    const rx = dx * cosT - dy * sinT, ry = (dx * sinT + dy * cosT) / 0.32;
    const rr = Math.sqrt(rx * rx + ry * ry);
    const inRing = rr > R * 1.32 && rr < R * 1.78;
    const inPlanet = dx * dx + dy * dy < R * R;
    const front = ry > 0; // lower half of the ellipse passes in front of the planet
    if (inRing && (front || !inPlanet)) return ring;
    if (inPlanet) {
      const by = (dx * sinT + dy * cosT) / R; // band coordinate across the disk
      if ((by > 0.18 && by < 0.34) || (by < -0.2 && by > -0.3)) return band;
      return planet;
    }
    for (const [sx, sy, sr] of stars) if ((u - sx) ** 2 + (v - sy) ** 2 < sr * sr) return star;
    return bg;
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let r = 0, g = 0, b = 0;
    for (let j = 0; j < SS; j++) for (let i = 0; i < SS; i++) {
      const c = colorAt((x + (i + 0.5) / SS) / size, (y + (j + 0.5) / SS) / size);
      r += c[0]; g += c[1]; b += c[2];
    }
    const k = (y * size + x) * 4, n = SS * SS;
    pixels[k] = r / n; pixels[k + 1] = g / n; pixels[k + 2] = b / n; pixels[k + 3] = 255;
  }
  return pixels;
}

// ── PNG encoding (pure Node.js, no npm) ──────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function u32(n) {
  return Buffer.from([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function chunk(type, data) {
  const t   = Buffer.from(type, 'ascii');
  const d   = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const crc = crc32(Buffer.concat([t, d]));
  return Buffer.concat([u32(d.length), t, d, u32(crc)]);
}

function encodePNG(pixels, size) {
  const sig  = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = chunk('IHDR', Buffer.concat([u32(size), u32(size), Buffer.from([8, 6, 0, 0, 0])]));
  const raw = [];
  for (let y = 0; y < size; y++) {
    raw.push(0);
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      raw.push(pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]);
    }
  }
  const idat = chunk('IDAT', zlib.deflateSync(Buffer.from(raw), { level: 6 }));
  const iend = chunk('IEND', Buffer.alloc(0));
  return Buffer.concat([sig, ihdr, idat, iend]);
}

for (const size of [192, 512]) {
  const filename = `icon-${size}.png`;
  fs.writeFileSync(filename, encodePNG(generateIcon(size), size));
  console.log(`Created ${filename}`);
}
