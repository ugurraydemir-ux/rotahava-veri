// Global rüzgâr / sıcaklık / yağış / dalga ızgarası: NOAA GFS 1° + GFS-Wave 0,25° (AWS Open Data, anahtarsız)
// → RHG1 (fv 2) dosyaları. Bağımlılık yok (Node 20+).
//
//   node scripts/global_noaa.mjs --out dist/latest/global [--prev URL] [--steps N] [--cycle YYYYMMDDHH]
//
// Çıktı (--out altında):
//   gfs_wind.bin(.gz)   nt adım, ws/wd/wg, tüm noktalar
//   gfs_basinc.bin(.gz) nt adım, pm (deniz seviyesi basıncı, hPa), tüm noktalar
//   gfs_wind_uzak.bin(.gz), gfs_basinc_uzak.bin(.gz)  aynı alanlar, f114–f258, 6 saatlik (6–10. günler; uygulama
//                       yalnız o günlere bakılınca indirir; alınamazsa atlanır)
//   gfs_wave.bin(.gz)   nt adım, wh/wd2/wp, dalgası olan noktalar (dalga yoksa üretilmez)
//   adim/000.bin.gz …   her adım tek dosya: ws, wd, wg, ta, pr (+ wh, wd2, wp)
//   blok/{bi}_{bj}.bin.gz  10°×10° (11×11 nokta, kenarlar 1 nokta çakışır), nt adım, tüm değişkenler
//   manifest.json
// Başarısızlıkta: --prev verilmişse önceki yayın (manifest + dosyaları) indirilip --out'a yazılır, çıkış 0;
// değilse (ya da o da olmazsa) çıkış 1. Çıktı önce geçici klasöre yazılır; yarım çıktı yayınlanmaz.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { encodeRhg1, readRhg1, NODATA } from './rhg1.mjs';
import { decodeGrib2 } from './grib2.mjs';

const BASE = (process.env.GFS_BASE_URL || 'https://noaa-gfs-bdp-pds.s3.amazonaws.com').replace(/\/$/, '');
const STEP_H = 3, STEPS = 40, LAST_F = (STEPS - 1) * STEP_H; // f000..f117
// Uzak günler: ilk dosyanın sonuyla (f117) çakışsın diye f114'ten başlar; önceki akşamın döngüsünde bile 10. günü kapsar.
const FAR_H = 6, FAR = Array.from({ length: 25 }, (_, i) => 114 + i * FAR_H); // f114..f258
const MAX_PAR = 6, TRIES = 3, TIMEOUT_MS = 60e3, MAX_BACK_CYCLES = 4;
export const G = { latMin: -78, latMax: 80, lonMin: -180, lonMax: 179, step: 1 };
export const NLAT = 159, NLON = 360, NP = NLAT * NLON, BLOK = 10;
export const NBI = Math.ceil((NLAT - 1) / BLOK), NBJ = NLON / BLOK; // 16 × 36
export const ATTRIBUTION = 'NOAA/NCEP GFS (kamu malı)';
const KN = 1.943844;
// [anahtar, ölçek]
const ATM = [['ws', 10], ['wd', 1], ['wg', 10], ['ta', 10], ['pr', 10]];
const SEA = [['wh', 100], ['wd2', 1], ['wp', 10]];
// idx seçimi: [ad, VAR, LEVEL, [disiplin, kategori, numara]]
const ATM_MSG = [['u', 'UGRD', '10 m above ground', [0, 2, 2]], ['v', 'VGRD', '10 m above ground', [0, 2, 3]],
  ['gust', 'GUST', 'surface', [0, 2, 22]], ['t', 'TMP', '2 m above ground', [0, 0, 0]]];
const PRATE = [0, 1, 7];
// Deniz seviyesi basıncı (Eta indirgemesi): dağlık yerde PRMSL'den düzgündür, eş basınç çizgileri için.
const MSLET = ['pm', 'MSLET', 'mean sea level', [0, 3, 192]];
const WAVE_MSG = [['wh', 'HTSGW', 'surface', [10, 0, 3]], ['wp', 'PERPW', 'surface', [10, 0, 11]], ['wd2', 'DIRPW', 'surface', [10, 0, 10]]];

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const q16 = (x) => (Number.isFinite(x) ? Math.max(-32767, Math.min(32767, Math.round(x))) : NODATA);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const f3 = (f) => String(f).padStart(3, '0');

// ---- HTTP: en çok 6 eşzamanlı istek, 3 deneme, üstel geri çekilme, 60 sn zaman aşımı ----
let active = 0; const waiters = [];
async function slot(fn) {
  while (active >= MAX_PAR) await new Promise((r) => waiters.push(r));
  active++;
  try { return await fn(); } finally { active--; waiters.shift()?.(); }
}
class NotFound extends Error {}
let bytesIn = 0, requests = 0;
async function get(url, range) {
  let last;
  for (let i = 0; i < TRIES; i++) {
    if (i) await sleep(2000 * 2 ** (i - 1));
    try {
      return await slot(async () => {
        requests++;
        const r = await fetch(url, { headers: range ? { Range: `bytes=${range[0]}-${range[1] ?? ''}` } : {}, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (r.status === 404 || r.status === 403) throw new NotFound(`${r.status} ${url}`);
        if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
        const b = Buffer.from(await r.arrayBuffer());
        if (range && range[1] != null && b.length !== range[1] - range[0] + 1) throw new Error(`kısa yanıt ${b.length} B ${url}`);
        bytesIn += b.length;
        return b;
      });
    } catch (e) {
      if (e instanceof NotFound) throw e;
      last = e;
      log(`  yeniden denenecek (${i + 1}/${TRIES}): ${e.message}`);
    }
  }
  throw last;
}
const exists = async (url) => { try { await get(url); return true; } catch (e) { if (e instanceof NotFound) return false; throw e; } };

// ---- GFS dosya adları ----
const ymd = (c) => new Date(c * 1000).toISOString().slice(0, 10).replace(/-/g, '');
const hh = (c) => new Date(c * 1000).toISOString().slice(11, 13);
const atmUrl = (c, f) => `${BASE}/gfs.${ymd(c)}/${hh(c)}/atmos/gfs.t${hh(c)}z.pgrb2.1p00.f${f3(f)}`;
const waveUrl = (c, f) => `${BASE}/gfs.${ymd(c)}/${hh(c)}/wave/gridded/gfswave.t${hh(c)}z.global.0p25.f${f3(f)}.grib2`;

export function parseIdx(text) {
  const rows = text.split('\n').filter(Boolean).map((l) => {
    const p = l.split(':');
    return { off: +p[1], v: p[3], lev: p[4], fc: p[5] };
  });
  rows.forEach((r, i) => { r.end = i + 1 < rows.length ? rows[i + 1].off - 1 : null; });
  return rows;
}

// İstenen mesajları ardışık aralıklarda birleştirip indirir, çözer; ad → alan
async function fetchMessages(url, idx, wanted) {
  const sel = wanted.map(([name, row, pid]) => ({ name, row, pid })).sort((a, b) => a.row.off - b.row.off);
  const groups = [];
  for (const s of sel) {
    const g = groups[groups.length - 1];
    if (g && g.end != null && s.row.off === g.end + 1) { g.items.push(s); g.end = s.row.end; }
    else groups.push({ start: s.row.off, end: s.row.end, items: [s] });
  }
  const out = {};
  await Promise.all(groups.map(async (g) => {
    const buf = await get(url, [g.start, g.end]);
    const fields = decodeGrib2(buf);
    if (fields.length !== g.items.length) throw new Error(`${url}: ${g.items.length} mesaj beklendi, ${fields.length} çözüldü`);
    g.items.forEach((it, i) => {
      const f = fields[i], [d, c, n] = it.pid;
      if (f.discipline !== d || f.category !== c || f.number !== n) throw new Error(`${url}: ${it.name} parametre kimliği tutmuyor (${f.discipline}/${f.category}/${f.number})`);
      out[it.name] = f;
    });
  }));
  return out;
}

function pick(idx, v, lev, f, url) {
  const m = idx.filter((r) => r.v === v && r.lev === lev);
  const want = f === 0 ? 'anl' : `${f} hour fcst`;
  const r = m.find((x) => x.fc === want) ?? (m.length === 1 ? m[0] : null);
  if (!r) throw new Error(`${url}.idx: ${v}:${lev} bulunamadı`);
  return r;
}

function checkGrid(f, ni, nj, d, url) {
  const g = f.grid;
  if (g.ni !== ni || g.nj !== nj || Math.abs(g.lat1 - 90) > 1e-3 || Math.abs(g.lon1) > 1e-3 || Math.abs(g.di - d) > 1e-4 || Math.abs(g.dj - d) > 1e-4 || g.scan !== 0)
    throw new Error(`${url}: beklenmeyen ızgara ${JSON.stringify(g)}`);
}

// GFS 1° (lat 90→−90, lon 0→359) → çıktı ızgarası indeksleri
const SRC1 = (() => {
  const a = new Int32Array(NP);
  for (let r = 0; r < NLAT; r++) for (let c = 0; c < NLON; c++) {
    const lat = G.latMin + r, lon = G.lonMin + c;
    a[r * NLON + c] = (90 - lat) * 360 + ((lon + 360) % 360);
  }
  return a;
})();

// GFS-Wave 0,25° → 1°: nokta geçerliyse aynısı; değilse ±0,5° (5×5) penceredeki geçerli değerlerin ortalaması
// (yön için vektör ortalaması). Kıyıya yakın 1° noktalarına da dalga değeri verir.
function waveTo1(f, isDir) {
  const v = f.values, NI = 1440, NJ = 721, out = new Float32Array(NP).fill(NaN);
  for (let k = 0; k < NP; k++) {
    const r = Math.floor(k / NLON), c = k % NLON;
    const j = (90 - (G.latMin + r)) * 4, i = (((G.lonMin + c) + 360) % 360) * 4;
    const x = v[j * NI + i];
    if (!Number.isNaN(x)) { out[k] = x; continue; }
    let s = 0, sx = 0, sy = 0, n = 0;
    for (let dj = -2; dj <= 2; dj++) {
      const jj = j + dj; if (jj < 0 || jj >= NJ) continue;
      for (let di = -2; di <= 2; di++) {
        const y = v[jj * NI + ((i + di + NI) % NI)];
        if (Number.isNaN(y)) continue;
        n++;
        if (isDir) { sx += Math.sin(y * Math.PI / 180); sy += Math.cos(y * Math.PI / 180); } else s += y;
      }
    }
    if (n) out[k] = isDir ? ((Math.atan2(sx, sy) * 180 / Math.PI) + 360) % 360 : s / n;
  }
  return out;
}

async function pickCycle(forced) {
  if (forced) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})$/.exec(forced);
    if (!m) throw new Error('--cycle YYYYMMDDHH olmalı');
    return Date.UTC(+m[1], m[2] - 1, +m[3], +m[4]) / 1000;
  }
  const now = Math.floor(Date.now() / 1000), c0 = now - (now % (6 * 3600));
  for (let i = 0; i < MAX_BACK_CYCLES; i++) {
    const c = c0 - i * 6 * 3600;
    if (await exists(`${atmUrl(c, LAST_F)}.idx`)) return c;
    log(`döngü ${ymd(c)} ${hh(c)}Z tamamlanmamış (f${LAST_F} yok), bir öncekine bakılıyor`);
  }
  throw new Error(`son ${MAX_BACK_CYCLES} döngüde tamamlanmış GFS yok`);
}

// ---- RHG1 dosyası (alt ızgara + zaman listesi) ----
function makeRhg1(D, base, { r0, nr, c0, nc, tList, vars, extra = {}, stepH = STEP_H }) {
  const np = nr * nc, gk = new Int32Array(np);
  for (let rr = 0; rr < nr; rr++) for (let cc = 0; cc < nc; cc++) gk[rr * nc + cc] = (r0 + rr) * NLON + ((c0 + cc) % NLON);
  let mask = '', sea = [];
  for (let k = 0; k < np; k++) { const s = D.seaMask[gk[k]]; mask += s ? '1' : '0'; if (s) sea.push(gk[k]); }
  const nt = tList.length, ns = sea.length;
  const blocks = vars.map(([key, , atm]) => {
    const src = D.data[key], pts = atm ? gk : sea, n = pts.length, a = new Int16Array(nt * n);
    tList.forEach((t, ti) => { for (let q = 0; q < n; q++) a[ti * n + q] = src[t * NP + pts[q]]; });
    return a;
  });
  const header = {
    ...base, grid: { latMin: G.latMin + r0, latMax: G.latMin + r0 + nr - 1, lonMin: G.lonMin + c0, lonMax: G.lonMin + c0 + nc - 1, step: 1 },
    nlat: nr, nlon: nc, nt, ns, stepHours: stepH, horizonHours: (nt - 1) * stepH, times: tList.map((t) => D.times[t]),
    vars: vars.map(([k, scale, atm]) => ({ k, atm, scale })), ...extra,
    npts: np, pmask: '1'.repeat(np), mask,
  };
  const bin = encodeRhg1(header, blocks);
  readRhg1(bin); // kendi okuyucumuzla doğrula
  return bin;
}

// u, v, ani rüzgâr, sıcaklık (varsa) ve basıncı [data]'nın [s]. adımına yazar.
function storeAtm(data, s, F) {
  const u = F.u.values, v = F.v.values, g = F.gust.values, t = F.t?.values, pm = F.pm.values, o = s * NP;
  for (let k = 0; k < NP; k++) {
    const q = SRC1[k], uu = u[q], vv = v[q];
    data.ws[o + k] = q16(Math.hypot(uu, vv) * KN * 10);
    let d = Math.round((Math.atan2(-uu, -vv) * 180 / Math.PI + 360) % 360);
    if (d === 360) d = 0;
    data.wd[o + k] = Number.isFinite(uu) && Number.isFinite(vv) ? d : NODATA;
    data.wg[o + k] = q16(g[q] * KN * 10);
    if (t) data.ta[o + k] = q16((t[q] - 273.15) * 10);
    data.pm[o + k] = q16(pm[q] / 10); // Pa → hPa × 10
  }
}

// Uzak günler (6 saatlik): rüzgâr ve basınç. Hata fırlatırsa çağıran atlar.
async function fetchFar(cycle) {
  const data = {};
  for (const k of ['ws', 'wd', 'wg', 'pm']) data[k] = new Int16Array(FAR.length * NP).fill(NODATA);
  await Promise.all(FAR.map(async (f, s) => {
    const url = atmUrl(cycle, f), idx = parseIdx((await get(`${url}.idx`)).toString('utf8'));
    const F = await fetchMessages(url, idx, [...ATM_MSG.filter(([n]) => n !== 't'), MSLET].map(([n, v, lev, pid]) => [n, pick(idx, v, lev, f, url), pid]));
    for (const k in F) {
      checkGrid(F[k], 360, 181, 1, url);
      if (F[k].refTime !== cycle) throw new Error(`${url}: döngü zamanı tutmuyor`);
    }
    storeAtm(data, s, F);
  }));
  for (const [k, lo, hi] of [['ws', 0, 2000], ['wg', 0, 2500], ['pm', 8500, 11000]]) {
    for (const x of data[k]) if (x === NODATA || x < lo || x > hi) throw new Error(`uzak ${k}: aralık dışı ya da boş (${x})`);
  }
  return { data, times: FAR.map((f) => cycle + f * 3600) };
}

async function produce(outDir, nSteps, forcedCycle) {
  const t0 = Date.now();
  const cycle = await pickCycle(forcedCycle);
  const runIso = new Date(cycle * 1000).toISOString();
  log(`döngü: ${ymd(cycle)} ${hh(cycle)}Z, ${nSteps} adım (f000–f${f3((nSteps - 1) * STEP_H)})`);
  let withWave = await exists(`${waveUrl(cycle, (nSteps - 1) * STEP_H)}.idx`);
  if (!withWave) log('UYARI: bu döngü için GFS-Wave yok; dalgasız üretilecek');
  const times = Array.from({ length: nSteps }, (_, s) => cycle + s * STEP_H * 3600);
  const data = {};
  data.pm = new Int16Array(nSteps * NP).fill(NODATA);
  for (const [k] of ATM) data[k] = new Int16Array(nSteps * NP).fill(NODATA);
  const wave = { wh: [], wp: [], wd2: [] };
  const prRaw = [];
  let waveErr = null, doneSteps = 0;

  await Promise.all(times.map(async (_, s) => {
    const f = s * STEP_H, url = atmUrl(cycle, f);
    const idx = parseIdx((await get(`${url}.idx`)).toString('utf8'));
    const wanted = [...ATM_MSG, MSLET].map(([n, v, lev, pid]) => [n, pick(idx, v, lev, f, url), pid]);
    let prRow = null;
    if (f > 0) {
      for (const r of idx) {
        const m = /^(\d+)-(\d+) hour ave fcst$/.exec(r.fc ?? '');
        if (r.v === 'PRATE' && r.lev === 'surface' && m && +m[2] === f) { prRow = { ...r, a: +m[1], b: +m[2] }; break; }
      }
      if (!prRow) throw new Error(`${url}.idx: PRATE ortalaması yok`);
      wanted.push(['pr', prRow, PRATE]);
    }
    const F = await fetchMessages(url, idx, wanted);
    for (const k in F) {
      checkGrid(F[k], 360, 181, 1, url);
      if (F[k].refTime !== cycle) throw new Error(`${url}: döngü zamanı tutmuyor`);
    }
    storeAtm(data, s, F);
    prRaw[s] = prRow ? { a: prRow.a, b: prRow.b, v: F.pr.values } : null;
    if (withWave) {
      try {
        const wu = waveUrl(cycle, f);
        const widx = parseIdx((await get(`${wu}.idx`)).toString('utf8'));
        const W = await fetchMessages(wu, widx, WAVE_MSG.map(([n, vv, lev, pid]) => [n, pick(widx, vv, lev, f, wu), pid]));
        for (const k in W) { checkGrid(W[k], 1440, 721, 0.25, wu); if (W[k].refTime !== cycle) throw new Error(`${wu}: döngü zamanı tutmuyor`); }
        wave.wh[s] = waveTo1(W.wh, false); wave.wp[s] = waveTo1(W.wp, false); wave.wd2[s] = waveTo1(W.wd2, true);
      } catch (e) { waveErr = waveErr ?? e; }
    }
    if (++doneSteps % 10 === 0 || doneSteps === nSteps) log(`  ${doneSteps}/${nSteps} adım indirildi`);
  }));

  // Yağış: GFS ortalamaları 6 saatlik pencerelerde birikir (0-3, 0-6, 6-9, 6-12 …).
  // Adımı biten 3 saatin ortalamasına çevrilir (Akdeniz dosyalarıyla aynı tanım): (ort_ab·(b−a) − ort_önceki·(b−3−a)) / 3
  for (let s = 0; s < nSteps; s++) {
    const r = prRaw[s];
    if (!r) continue;
    const p = prRaw[s - 1], o = s * NP;
    const deacc = r.b - r.a > STEP_H && p && p.a === r.a && p.b === r.b - STEP_H;
    if (r.b - r.a > STEP_H && !deacc) log(`UYARI: f${f3(r.b)} yağışı ${r.a}-${r.b} sa ortalaması olarak kaldı`);
    for (let k = 0; k < NP; k++) {
      const q = SRC1[k];
      let x = r.v[q];
      if (deacc) x = Math.max(0, (x * (r.b - r.a) - p.v[q] * (p.b - p.a)) / STEP_H);
      data.pr[o + k] = q16(x * 3600 * 10);
    }
  }

  if (waveErr) { log(`UYARI: dalga atlandı: ${waveErr.message}`); withWave = false; }
  const seaMask = new Uint8Array(NP);
  if (withWave) {
    for (const [k, scale] of SEA) {
      data[k] = new Int16Array(nSteps * NP).fill(NODATA);
      for (let s = 0; s < nSteps; s++) {
        const a = wave[k][s], o = s * NP;
        for (let i = 0; i < NP; i++) {
          let x = a[i];
          if (k === 'wd2' && Number.isFinite(x)) { x = Math.round(x) % 360; data[k][o + i] = x; continue; }
          data[k][o + i] = q16(x * scale);
        }
      }
    }
    for (let s = 0; s < nSteps; s++) for (let i = 0; i < NP; i++) if (data.wh[s * NP + i] !== NODATA) seaMask[i] = 1;
  }
  const D = { data, seaMask, times };
  const ns = seaMask.reduce((a, b) => a + b, 0);

  // Akla yatkınlık denetimi (bozuk çözme yayına çıkmasın)
  const stat = (key, scale) => { let mn = Infinity, mx = -Infinity, n = 0; for (const x of data[key]) if (x !== NODATA) { n++; if (x < mn) mn = x; if (x > mx) mx = x; } return { mn: mn / scale, mx: mx / scale, n }; };
  const lim = { pm: [850, 1100], ws: [0, 200], wd: [0, 359], wg: [0, 250], ta: [-90, 60], pr: [0, 500], wh: [0, 25], wp: [0, 40], wd2: [0, 359] };
  for (const [k, scale] of [['pm', 10], ...ATM, ...(withWave ? SEA : [])]) {
    const st = stat(k, scale);
    log(`  ${k}: ${st.mn} … ${st.mx} (${st.n} değer)`);
    if (st.mn < lim[k][0] || st.mx > lim[k][1]) throw new Error(`${k} değer aralığı dışı: ${st.mn} … ${st.mx}`);
    if (k !== 'pr' && st.n < nSteps * (k in { wh: 1, wp: 1, wd2: 1 } ? 1000 : NP)) throw new Error(`${k}: eksik değer (${st.n})`);
  }
  if (withWave && ns < 20000) throw new Error(`dalga noktası çok az: ${ns}`);

  // Uzak günler yalnız tam çalıştırmada; alınamazsa yayın onsuz sürer (uygulama 6. günden sonra bölge dışını boş bırakır).
  let far = null;
  if (nSteps === STEPS) {
    try {
      far = await fetchFar(cycle);
      log(`  uzak günler: ${FAR.length} adım (f${FAR[0]}–f${FAR.at(-1)})`);
    } catch (e) { log(`UYARI: uzak günler atlandı: ${e.message}`); }
  }

  // ---- Yazım ----
  const stage = `${outDir}.yeni`;
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.join(stage, 'adim'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'blok'), { recursive: true });
  const base = {
    v: 1, fv: 2, fetchedAt: Date.now(), source: 'NOAA/NCEP GFS', attribution: ATTRIBUTION, windModel: 'GFS 1°',
    waveModel: withWave ? 'GFS-Wave' : null, model: { id: 'gfs_global', name: 'NOAA GFS 1°', resolution: '1° (~111 km)', runInit: runIso },
    precipitation: 'mm/sa, adımı biten 3 saatin ortalaması',
  };
  const ATMV = ATM.map(([k, s]) => [k, s, true]), SEAV = withWave ? SEA.map(([k, s]) => [k, s, false]) : [];
  const all = Array.from({ length: nSteps }, (_, i) => i);
  const gz = (b) => zlib.gzipSync(b, { level: 9 });
  const sizes = {};
  const files = { wind: 'gfs_wind.bin.gz', wind_bin: 'gfs_wind.bin',
    pressure: 'gfs_basinc.bin.gz', pressure_bin: 'gfs_basinc.bin', wave: null, wave_bin: null,
    adim: 'adim/{i3}.bin.gz', blok: 'blok/{bi}_{bj}.bin.gz', blok_size: BLOK, blok_nbi: NBI, blok_nbj: NBJ, blok_points: BLOK + 1 };
  const sha = {};
  const writeBoth = (name, bin) => {
    const z = gz(bin);
    fs.writeFileSync(path.join(stage, `${name}.bin`), bin);
    fs.writeFileSync(path.join(stage, `${name}.bin.gz`), z);
    sha[`${name}.bin`] = sha256(bin);
    return [bin.length, z.length];
  };
  [sizes.wind_bin, sizes.wind_gz] = writeBoth('gfs_wind', makeRhg1(D, base, { r0: 0, nr: NLAT, c0: 0, nc: NLON, tList: all, vars: ATMV.slice(0, 3) }));
  [sizes.pressure_bin, sizes.pressure_gz] = writeBoth('gfs_basinc', makeRhg1(D, base, { r0: 0, nr: NLAT, c0: 0, nc: NLON, tList: all, vars: [['pm', 10, true]] }));
  if (far) {
    const FD = { data: far.data, seaMask, times: far.times }, w = { r0: 0, nr: NLAT, c0: 0, nc: NLON, tList: FAR.map((_, i) => i), stepH: FAR_H };
    [sizes.wind_far_bin, sizes.wind_far_gz] = writeBoth('gfs_wind_uzak', makeRhg1(FD, base, { ...w, vars: ATMV.slice(0, 3) }));
    [sizes.pressure_far_bin, sizes.pressure_far_gz] = writeBoth('gfs_basinc_uzak', makeRhg1(FD, base, { ...w, vars: [['pm', 10, true]] }));
    Object.assign(files, { wind_far: 'gfs_wind_uzak.bin.gz', wind_far_bin: 'gfs_wind_uzak.bin', pressure_far: 'gfs_basinc_uzak.bin.gz', pressure_far_bin: 'gfs_basinc_uzak.bin' });
  }
  if (withWave) {
    [sizes.wave_bin, sizes.wave_gz] = writeBoth('gfs_wave', makeRhg1(D, base, { r0: 0, nr: NLAT, c0: 0, nc: NLON, tList: all, vars: SEAV }));
    files.wave = 'gfs_wave.bin.gz'; files.wave_bin = 'gfs_wave.bin';
  }
  sizes.adim_gz = [];
  for (let s = 0; s < nSteps; s++) {
    const z = gz(makeRhg1(D, base, { r0: 0, nr: NLAT, c0: 0, nc: NLON, tList: [s], vars: [...ATMV, ...SEAV], extra: { step: s } }));
    fs.writeFileSync(path.join(stage, 'adim', `${f3(s)}.bin.gz`), z);
    sizes.adim_gz.push(z.length);
  }
  let bt = 0, bm = 0;
  for (let bi = 0; bi < NBI; bi++) for (let bj = 0; bj < NBJ; bj++) {
    const r0 = bi * BLOK, nr = Math.min(BLOK + 1, NLAT - r0);
    const z = gz(makeRhg1(D, base, { r0, nr, c0: bj * BLOK, nc: BLOK + 1, tList: all, vars: [...ATMV, ...SEAV], extra: { blok: [bi, bj] } }));
    fs.writeFileSync(path.join(stage, 'blok', `${bi}_${bj}.bin.gz`), z);
    bt += z.length; bm = Math.max(bm, z.length);
  }
  const adimTotal = sizes.adim_gz.reduce((a, b) => a + b, 0);
  const summary = {
    wind_bin: sizes.wind_bin, wind_gz: sizes.wind_gz, pressure_bin: sizes.pressure_bin, pressure_gz: sizes.pressure_gz, wave_bin: sizes.wave_bin ?? 0, wave_gz: sizes.wave_gz ?? 0,
    far_total: (sizes.wind_far_bin ?? 0) + (sizes.wind_far_gz ?? 0) + (sizes.pressure_far_bin ?? 0) + (sizes.pressure_far_gz ?? 0), wind_far_gz: sizes.wind_far_gz ?? 0, pressure_far_gz: sizes.pressure_far_gz ?? 0,
    adim_count: nSteps, adim_gz_total: adimTotal, adim_gz_max: Math.max(...sizes.adim_gz),
    blok_count: NBI * NBJ, blok_gz_total: bt, blok_gz_max: bm,
  };
  summary.total = summary.wind_bin + summary.wind_gz + summary.pressure_bin + summary.pressure_gz + summary.wave_bin + summary.wave_gz + summary.far_total + adimTotal + bt;
  const manifest = {
    format: 'RHG1', format_version: 2, status: 'yeni', source: 'NOAA/NCEP GFS', attribution: ATTRIBUTION, license: 'Kamu malı (NOAA)',
    model: 'NOAA GFS 1°', wave_model: withWave ? 'GFS-Wave 0,25° → 1°' : null,
    run_time: runIso, generated_at: new Date().toISOString(), grid: { ...G, nlat: NLAT, nlon: NLON, npts: NP, sea_points: ns },
    step_hours: STEP_H, steps: nSteps, horizon_hours: (nSteps - 1) * STEP_H, times,
    ...(far && { far: { step_hours: FAR_H, steps: FAR.length, first: far.times[0], last: far.times.at(-1) } }),
    vars: {
      ws: 'rüzgâr hızı 10 m (kn)', wd: 'rüzgârın geldiği yön (°)', wg: 'ani rüzgâr (kn)', ta: 'sıcaklık 2 m (°C)',
      pm: 'deniz seviyesi basıncı (hPa; yalnız gfs_basinc.bin)',
      pr: 'yağış (mm/sa, adımı biten 3 saatin ortalaması)', ...(withWave && { wh: 'belirgin dalga yüksekliği (m)', wd2: 'baskın dalga yönü, geldiği (°)', wp: 'baskın dalga periyodu (s)' }),
    },
    files, sha256: sha, sizes: summary,
  };
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 1));
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(path.resolve(outDir)), { recursive: true });
  fs.renameSync(stage, outDir);
  const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
  log(`tamam: ${((Date.now() - t0) / 1000).toFixed(0)} sn, ${requests} istek, ${(bytesIn / 1048576).toFixed(1)} MB indirildi, deniz noktası ${ns}`);
  log(`  rüzgâr ${kb(summary.wind_bin)} (gz ${kb(summary.wind_gz)}) · basınç ${kb(summary.pressure_bin)} (gz ${kb(summary.pressure_gz)}) · dalga ${kb(summary.wave_bin)} (gz ${kb(summary.wave_gz)})`);
  log(`  adım gz: en büyük ${kb(summary.adim_gz_max)}, toplam ${kb(adimTotal)} · blok gz: ${NBI * NBJ} dosya, en büyük ${kb(bm)}, toplam ${kb(bt)} · uzak günler gz: rüzgâr ${kb(summary.wind_far_gz)}, basınç ${kb(summary.pressure_far_gz)}`);
  log(`  yayın toplamı ${(summary.total / 1048576).toFixed(1)} MB`);
  return manifest;
}

// ---- Önceki yayını kopyalama ----
export function listFiles(m) {
  const f = m.files, out = [f.wind, f.wind_bin, f.pressure, f.pressure_bin, f.wind_far, f.wind_far_bin, f.pressure_far, f.pressure_far_bin, f.wave, f.wave_bin].filter(Boolean);
  for (let s = 0; s < m.steps; s++) out.push(f.adim.replace('{i3}', f3(s)));
  for (let bi = 0; bi < f.blok_nbi; bi++) for (let bj = 0; bj < f.blok_nbj; bj++) out.push(f.blok.replace('{bi}', bi).replace('{bj}', bj));
  return out;
}

async function restorePrev(prev, outDir, reason) {
  if (!/^https?:\/\//.test(prev)) throw new Error('--prev http(s) adresi olmalı');
  const baseUrl = prev.endsWith('/') ? prev : `${prev}/`;
  const m = JSON.parse((await get(`${baseUrl}manifest.json`)).toString('utf8'));
  if (m.format !== 'RHG1' || !m.files || !Number.isInteger(m.steps)) throw new Error('önceki manifest geçersiz');
  const names = listFiles(m);
  for (const n of names) if (!/^[\w/.-]+$/.test(n) || n.includes('..')) throw new Error(`önceki manifestte geçersiz dosya adı: ${n}`);
  const stage = `${outDir}.onceki`;
  fs.rmSync(stage, { recursive: true, force: true });
  await Promise.all(names.map(async (n) => {
    const b = await get(baseUrl + n);
    fs.mkdirSync(path.dirname(path.join(stage, n)), { recursive: true });
    fs.writeFileSync(path.join(stage, n), b);
  }));
  for (const [n, h] of Object.entries(m.sha256 ?? {})) if (sha256(fs.readFileSync(path.join(stage, n))) !== h) throw new Error(`önceki ${n}: sha256 tutmuyor`);
  m.status = 'önceki'; m.reason = String(reason).slice(0, 300); m.copied_at = new Date().toISOString();
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(m, null, 1));
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(path.resolve(outDir)), { recursive: true });
  fs.renameSync(stage, outDir);
  log(`önceki yayın kopyalandı: ${names.length} dosya, run ${m.run_time}`);
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const outDir = opt('--out'), prev = opt('--prev'), steps = opt('--steps') ? +opt('--steps') : STEPS;
  if (!outDir) { console.error('kullanım: node scripts/global_noaa.mjs --out DİZİN [--prev URL] [--steps N] [--cycle YYYYMMDDHH]'); process.exit(2); }
  if (!Number.isInteger(steps) || steps < 1 || steps > STEPS) { console.error(`--steps 1–${STEPS} olmalı`); process.exit(2); }
  try {
    await produce(outDir, steps, opt('--cycle'));
  } catch (e) {
    console.error(`HATA: üretim başarısız: ${e.message}`);
    fs.rmSync(`${outDir}.yeni`, { recursive: true, force: true });
    if (!prev) process.exit(1);
    try { await restorePrev(prev, outDir, e.message); }
    catch (e2) { console.error(`HATA: önceki yayın da alınamadı: ${e2.message}`); fs.rmSync(`${outDir}.onceki`, { recursive: true, force: true }); process.exit(1); }
  }
}

if (process.argv[1]?.endsWith('global_noaa.mjs')) main();
