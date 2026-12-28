// Global (NOAA GFS) çıktı denetimi: manifest, dosyalar, boyutlar, RHG1 okunuyor mu, değer aralıkları,
// bloklar rüzgâr dosyasıyla aynı mı.
//   node scripts/verify_global.mjs dist/latest/global [--min-steps 40]
// Hata → çıkış kodu 1. Adım dosyası gz > 600 KB yalnız uyarıdır.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { readRhg1 } from './rhg1.mjs';

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a)) || 'dist/latest/global';
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const minSteps = +opt('--min-steps', 40);
const errors = [], warns = [];
const fail = (m) => errors.push(m);
const NLAT = 159, NLON = 360;
const LIM = { pm: [850, 1100], ws: [0, 200], wd: [0, 359], wg: [0, 250], ta: [-90, 60], pr: [0, 500], wh: [0, 25], wd2: [0, 359], wp: [0, 40] };

function done() {
  for (const w of warns) console.warn('UYARI:', w);
  if (errors.length) { for (const e of errors) console.error('HATA:', e); process.exit(1); }
  console.log('global denetim tamam');
  process.exit(0);
}
const mf = path.join(dir, 'manifest.json');
if (!fs.existsSync(mf)) { fail(`${mf} yok`); done(); }
const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
if (m.format !== 'RHG1' || m.format_version !== 2) fail('manifest biçim alanları');
if (!m.attribution?.includes('NOAA')) fail('manifest atıf eksik');
if (!['yeni', 'önceki'].includes(m.status)) fail(`manifest durumu: ${m.status}`);
if (m.status === 'önceki') warns.push(`önceki yayın kullanılıyor (${m.reason ?? '?'})`);
if (!Number.isInteger(m.steps) || m.steps < minSteps) fail(`adım sayısı ${m.steps} < ${minSteps}`);
if (m.times?.length !== m.steps) fail('times uzunluğu steps değil');
if (m.times?.some((t, i) => i && t - m.times[i - 1] !== m.step_hours * 3600)) fail('times aralığı step_hours değil');
const ageH = (Date.now() - Date.parse(m.run_time)) / 3.6e6;
if (!(ageH >= 0 && ageH < 72)) warns.push(`run_time ${m.run_time} ${ageH.toFixed(0)} sa eski`);
const f = m.files ?? {};

function rhg(name, { gz, min }) {
  const p = path.join(dir, name);
  if (!fs.existsSync(p)) { fail(`${name} yok`); return null; }
  let b = fs.readFileSync(p);
  if (b.length < min) fail(`${name}: ${b.length} B < ${min} B`);
  if (gz) { try { b = zlib.gunzipSync(b); } catch { fail(`${name}: gzip açılamadı`); return null; } }
  try { return readRhg1(b); } catch (e) { fail(`${name}: RHG1 okunamadı: ${e.message}`); return null; }
}
function ranges(name, r) {
  for (const v of r.h.vars) {
    const a = r.vars[v.k]; let mn = Infinity, mx = -Infinity, n = 0;
    for (const x of a) if (!Number.isNaN(x)) { n++; if (x < mn) mn = x; if (x > mx) mx = x; }
    const [lo, hi] = LIM[v.k] ?? [-Infinity, Infinity];
    if (v.k !== 'pr' && n === 0) fail(`${name}: ${v.k} tamamen boş`);
    if (n && (mn < lo || mx > hi)) fail(`${name}: ${v.k} aralık dışı ${mn} … ${mx}`);
  }
}

// Rüzgâr
const W = rhg(f.wind_bin ?? 'gfs_wind.bin', { min: m.steps * 3 * NLAT * NLON * 2 });
if (W) {
  if (W.h.nlat !== NLAT || W.h.nlon !== NLON || W.h.nt !== m.steps) fail('rüzgâr: boyutlar');
  if (JSON.stringify(W.h.vars.map((v) => v.k)) !== '["ws","wd","wg"]') fail('rüzgâr: değişkenler');
  if (W.h.pmask !== '1'.repeat(NLAT * NLON)) fail('rüzgâr: pmask tümü 1 değil');
  ranges('rüzgâr', W);
  const gzp = path.join(dir, f.wind);
  if (!fs.existsSync(gzp) || !zlib.gunzipSync(fs.readFileSync(gzp)).equals(fs.readFileSync(path.join(dir, f.wind_bin)))) fail('rüzgâr .gz içeriği .bin ile aynı değil');
  console.log(`rüzgâr: ${m.steps} adım, run ${m.run_time}, ${fs.statSync(path.join(dir, f.wind_bin)).size} B`);
}
for (const [n, h] of Object.entries(m.sha256 ?? {})) {
  const p = path.join(dir, n);
  if (fs.existsSync(p) && crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') !== h) fail(`${n}: sha256 tutmuyor`);
}
// Basınç (25.12.2026 öncesi yayında yoktu: önceki yayın kopyalanırsa yalnız uyarı)
if (f.pressure_bin) {
  const P = rhg(f.pressure_bin, { min: m.steps * NLAT * NLON * 2 });
  if (P) {
    if (P.h.nlat !== NLAT || P.h.nlon !== NLON || P.h.nt !== m.steps || P.h.vars[0]?.k !== 'pm') fail('basınç: boyutlar');
    ranges('basınç', P);
    const gzp = path.join(dir, f.pressure);
    if (!fs.existsSync(gzp) || !zlib.gunzipSync(fs.readFileSync(gzp)).equals(fs.readFileSync(path.join(dir, f.pressure_bin)))) fail('basınç .gz içeriği .bin ile aynı değil');
  }
} else warns.push('basınç dosyası yok');
// Uzak günler (isteğe bağlı): ilk dosyanın bitişiyle çakışır, 6 saatlik; çakışan saatte aynı değerler.
if (f.wind_far_bin) {
  const U = rhg(f.wind_far_bin, { min: 20 * 3 * NLAT * NLON * 2 }), UP = rhg(f.pressure_far_bin, { min: 20 * NLAT * NLON * 2 });
  for (const [n, r] of [['uzak rüzgâr', U], ['uzak basınç', UP]]) {
    if (!r) continue;
    ranges(n, r);
    if (r.h.stepHours !== 6 || r.h.times.some((t, i) => i && t - r.h.times[i - 1] !== 21600)) fail(`${n}: adım 6 saat değil`);
    if (r.h.times[0] > m.times.at(-1)) fail(`${n}: ilk dosyayla arada boşluk var`);
  }
  const s = U ? m.times.indexOf(U.h.times[0]) : -1;
  if (U && W && s >= 0) for (const k of [0, 5000, 33333, 57239]) if (W.vars.ws[s * W.np + k] !== U.vars.ws[k]) { fail('uzak rüzgâr çakışan saatte farklı'); break; }
  for (const [gzn, bin] of [[f.wind_far, f.wind_far_bin], [f.pressure_far, f.pressure_far_bin]]) {
    const p = path.join(dir, gzn);
    if (!fs.existsSync(p) || !zlib.gunzipSync(fs.readFileSync(p)).equals(fs.readFileSync(path.join(dir, bin)))) fail(`${gzn} içeriği .bin ile aynı değil`);
  }
  console.log(`uzak günler: ${U?.h.nt} adım × 6 sa`);
} else warns.push('uzak günler yok');
// Dalga (isteğe bağlı)
let ns = 0;
if (f.wave_bin) {
  const V = rhg(f.wave_bin, { min: m.steps * 3 * 20000 * 2 });
  if (V) {
    ns = V.h.ns;
    if (ns < 20000) fail(`dalga: deniz noktası çok az (${ns})`);
    if (V.h.nt !== m.steps) fail('dalga: adım sayısı');
    ranges('dalga', V);
    console.log(`dalga: ${ns} deniz noktası`);
  }
} else warns.push('dalga dosyası yok (GFS-Wave alınamadı)');

// Adım dosyaları
const sizes = [];
for (let s = 0; s < m.steps; s++) {
  const name = f.adim.replace('{i3}', String(s).padStart(3, '0'));
  const r = rhg(name, { gz: true, min: 50000 });
  if (!r) continue;
  sizes.push(fs.statSync(path.join(dir, name)).size);
  if (r.h.nt !== 1 || r.h.times[0] !== m.times[s]) fail(`${name}: zaman tutmuyor`);
  if (r.h.vars.length !== (f.wave_bin ? 8 : 5)) fail(`${name}: değişken sayısı ${r.h.vars.length}`);
  if (s === 0 || s === m.steps - 1 || s === 8) {
    ranges(name, r);
    if (W) for (const k of [0, 5000, 33333, 57239]) if (W.vars.ws[s * W.np + k] !== r.vars.ws[k]) { fail(`${name}: ws rüzgâr dosyasıyla aynı değil`); break; }
  }
}
const maxAdim = Math.max(...sizes);
if (maxAdim > 600 * 1024) warns.push(`adım dosyası gz ${(maxAdim / 1024) | 0} KB > 600 KB`);
console.log(`adım: ${sizes.length} dosya, gz en büyük ${(maxAdim / 1024) | 0} KB`);

// Bloklar: hepsi var mı; birkaçı rüzgâr dosyasıyla aynı mı (tarih çizgisi bloğu dahil)
let nb = 0;
for (let bi = 0; bi < f.blok_nbi; bi++) for (let bj = 0; bj < f.blok_nbj; bj++) {
  const name = f.blok.replace('{bi}', bi).replace('{bj}', bj);
  if (!fs.existsSync(path.join(dir, name))) { fail(`${name} yok`); continue; }
  nb++;
}
if (nb !== 16 * 36) fail(`blok sayısı ${nb} ≠ 576`);
for (const [bi, bj] of [[0, 0], [7, 21], [15, 35], [11, 19]]) {
  const name = f.blok.replace('{bi}', bi).replace('{bj}', bj);
  const r = rhg(name, { gz: true, min: 1000 });
  if (!r || !W) continue;
  const g = r.h.grid;
  if (g.latMin !== -78 + 10 * bi || g.lonMin !== -180 + 10 * bj || r.h.nlon !== 11 || r.h.nt !== m.steps) fail(`${name}: ızgara ${JSON.stringify(g)}`);
  ranges(name, r);
  for (const t of [0, m.steps - 1]) for (let i = 0; i < r.h.nlat; i += 5) for (let j = 0; j < r.h.nlon; j += 5) {
    const lat = g.latMin + i, lon = g.lonMin + j, lonW = ((lon + 180) % 360) - 180;
    const kw = (lat + 78) * NLON + (lonW + 180);
    if (W.vars.ws[t * W.np + kw] !== r.vars.ws[t * r.np + i * r.h.nlon + j]) { fail(`${name}: (${lat},${lon}) ws rüzgâr dosyasıyla aynı değil`); break; }
  }
}
console.log(`blok: ${nb} dosya`);
done();
