#!/usr/bin/env node
// Kıyı ızgarasının nokta listesi: config/kiyi_points.json (elle, seyrek çalıştırılır).
// Girdi: uygulamanın 0,01° deniz maskesi (OSM, ODbL).
//   node scripts/make_kiyi_points.mjs <app>/assets/nav
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = process.argv[2];
if (!dir) throw new Error('kullanım: make_kiyi_points.mjs <deniz maskesi klasörü>');
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'deniz_maskesi.json'), 'utf8'));
const M = { ...meta, ...(typeof meta.ham === 'object' ? meta.ham : {}) };
const bits = zlib.gunzipSync(fs.readFileSync(path.join(dir, 'deniz_maskesi_ham.bin')));
const cell = (r, c) => {
  if (r < 0 || c < 0 || r >= M.rows || c >= M.cols) return 0;
  const i = r * M.cols + c;
  return (bits[i >> 3] >> (7 - (i & 7))) & 1;
};

// Ege, İyon, Marmara ve Türkiye'nin Akdeniz kıyıları (Rodos, Kıbrıs dahil).
const G = { latMin: 34.4, latMax: 41.2, lonMin: 19, lonMax: 36.4, step: 0.1 };
// Kıyıdan bu kadar uzaktaki açık deniz genel ızgarada kalır (orada 0,5° yeterli); derece.
const NEAR = 0.5;
const nlat = Math.round((G.latMax - G.latMin) / G.step) + 1, nlon = Math.round((G.lonMax - G.lonMin) / G.step) + 1;
const np = nlat * nlon, frac = new Float32Array(np);
for (let k = 0; k < np; k++) {
  const lat = G.latMin + Math.floor(k / nlon) * G.step, lon = G.lonMin + (k % nlon) * G.step;
  const r0 = Math.round((M.latMax - lat) / M.step) - 5, c0 = Math.round((lon - M.lonMin) / M.step) - 5;
  let s = 0;
  for (let r = r0; r < r0 + 10; r++) for (let c = c0; c < c0 + 10; c++) s += cell(r, c);
  frac[k] = s / 100;
}
const any = (k, rad, f) => {
  const i = Math.floor(k / nlon), j = k % nlon;
  for (let a = Math.max(0, i - rad); a <= Math.min(nlat - 1, i + rad); a++)
    for (let b = Math.max(0, j - rad); b <= Math.min(nlon - 1, j + rad); b++) if (f(a * nlon + b)) return true;
  return false;
};
const mask = [], pmask = [];
for (let k = 0; k < np; k++) {
  const near = any(k, Math.round(NEAR / G.step), (q) => frac[q] < 0.6);
  const sea = frac[k] >= 0.15 && near;
  mask.push(sea ? 1 : 0);
  pmask.push(sea || (near && any(k, 1, (q) => frac[q] >= 0.5)) ? 1 : 0);
}
// Genel ızgaraya geçiş ağırlığı (0..9): açık denizdeki sınırdan ve kutu kenarından içeri 3 hücrede 0 → 9.
// Kara tarafında geçiş payı yok: kıyı bandı tam ağırlıkta, iç kara 0.
const R = 3;
const w = pmask.map((p, k) => {
  if (!p) return 0;
  const i = Math.floor(k / nlon), j = k % nlon;
  let d = Math.min(i, nlat - 1 - i, j, nlon - 1 - j, R);
  for (let a = Math.max(0, i - R); a <= Math.min(nlat - 1, i + R); a++)
    for (let b = Math.max(0, j - R); b <= Math.min(nlon - 1, j + R); b++) {
      const q = a * nlon + b;
      if (!pmask[q] && frac[q] >= 0.6) d = Math.min(d, Math.hypot(a - i, b - j) - 1);
    }
  return Math.round((9 * Math.max(0, d)) / R);
});
const n = (a) => a.reduce((x, y) => x + y, 0);
const out = {
  note: `Kıyı ızgarası: kıyıya ${NEAR}° içindeki deniz + 1 hücre kıyı bandı. Kaynak: OSM deniz maskesi 0,01° (ODbL).`,
  grid: G, nlat, nlon, counts: { total: np, sea: n(mask), points: n(pmask) }, mask: mask.join(''), pmask: pmask.join(''), agirlik: w.join(''),
};
fs.writeFileSync(path.join(ROOT, 'config', 'kiyi_points.json'), JSON.stringify(out, null, 1) + '\n');
console.log(out.counts);
if (process.argv[3] === '--harita') for (let i = nlat - 1; i >= 0; i -= 2) console.log(Array.from({ length: nlon }, (_, j) => (mask[i * nlon + j] ? String(w[i * nlon + j]) : pmask[i * nlon + j] ? '+' : '.')).join(''));
