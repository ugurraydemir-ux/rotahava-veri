#!/usr/bin/env node
// RotaHava veri hattı: Open-Meteo → dist/latest/{ecmwf,icon,gfs}.bin (RHG1) + manifest.json
// Node 20+, npm bağımlılığı yok (yerleşik fetch, zlib, crypto).
//
// Kullanım:
//   node scripts/build.mjs                    tam çalıştırma (config/points.json, 3 model + marine)
//   node scripts/build.mjs --points 5         duman testi: yalnız 5 nokta (≤ 20 çağrı)
//   node scripts/build.mjs --mock             ağsız sahte veri (testler için)
// Seçenekler: --out <klasör> (dist) · --points-file <json> · --start 2026-12-11T00:00Z · --models ecmwf,icon
//
// Ortam değişkenleri:
//   OPEN_METEO_API_KEY  doluysa customer-api.open-meteo.com + &apikey= (ücretli plan, kod değişmeden).
//   PREV_BASE_URL       önceki yayın (ör. https://<kullanıcı>.github.io/rotahava-veri/latest/); atlanan
//                       model (GFS gün aşırı kuralı) buradan aynen kopyalanır.
//   DAILY_BUDGET (9500) HOUR_CAP (4500) MINUTE_CAP (550) CHUNK (500)  – kota ayarları (çağrı = nokta).
//   GFS_ALTERNATE       auto (varsayılan: bütçe aşılırsa tek günlerde GFS atlanır) | always | never
//
// Çıkış kodları: 0 tamam · 1 beklenmeyen hata · 2 API hatası · 3 Open-Meteo günlük sınırı (429 Daily)
//                4 kendi günlük bütçemiz aşılacaktı. 0 dışındaki her durumda dist/latest DEĞİŞMEZ.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { encodeRhg1, readRhg1, NODATA } from './rhg1.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ATTRIBUTION = 'Open-Meteo.com (CC BY 4.0) · ECMWF, DWD, NOAA, Météo-France';
export const FORMAT_VERSION = 2;
const STEP_H = 3, STEPS = 40; // 5 gün, 3 saatlik

const MODELS = [
  // Çekim sırası: ECMWF en sona (00Z ECMWF Open-Meteo’da ~07:00–07:30 UTC’de hazır; iş 06:30’da başlar, ECMWF ~60. dakikada çekilir).
  { id: 'icon', api: 'icon_eu', meta: 'dwd_icon_eu', name: 'ICON-EU (DWD)', windModel: 'ICON-EU 7 km', resolution: '7 km (0,0625°)' },
  { id: 'gfs', api: 'gfs_global', meta: 'ncep_gfs025', name: 'GFS (NOAA NCEP)', windModel: 'GFS 0,25°', resolution: '0,25° (~27 km)' },
  { id: 'ecmwf', api: 'ecmwf_ifs025', meta: 'ecmwf_ifs025', name: 'ECMWF IFS 0,25°', windModel: 'ECMWF IFS 0,25°', resolution: '0,25° (~25 km)' },
];
// [anahtar, Open-Meteo değişkeni, ölçek]
const ATM = [['ws', 'wind_speed_10m', 10], ['wd', 'wind_direction_10m', 1], ['wg', 'wind_gusts_10m', 10], ['ta', 'temperature_2m', 10], ['pr', 'precipitation', 10]];
const SEA = [['wh', 'wave_height', 100], ['wd2', 'wave_direction', 1], ['wp', 'wave_period', 10], ['sh', 'swell_wave_height', 100],
  ['sd', 'swell_wave_direction', 1], ['sp', 'swell_wave_period', 10], ['sst', 'sea_surface_temperature', 10]];

class FatalError extends Error { code = 2; }
class DailyLimitError extends Error { code = 3; }
class BudgetError extends Error { code = 4; }

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const iso = (t) => new Date(t * 1000).toISOString().slice(0, 16);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const q16 = (x) => Math.max(-32767, Math.min(32767, Math.round(x)));

function parseArgs(argv) {
  const o = { points: 0, mock: false, out: path.join(ROOT, 'dist'), pointsFile: path.join(ROOT, 'config', 'points.json'), start: null, models: MODELS.map((m) => m.id) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} bir değer ister`);
      return argv[++i];
    };
    if (a === '--points') o.points = Number.parseInt(next(), 10);
    else if (a === '--mock') o.mock = true;
    else if (a === '--out') o.out = path.resolve(next());
    else if (a === '--points-file') o.pointsFile = path.resolve(next());
    else if (a === '--start') o.start = next();
    else if (a === '--models') o.models = next().split(',').map((s) => s.trim()).filter(Boolean);
    else throw new Error(`bilinmeyen argüman: ${a}`);
  }
  if (!(o.points >= 0) || o.points > 100) throw new Error('--points 0..100 olmalı');
  for (const id of o.models) if (!MODELS.some((m) => m.id === id)) throw new Error(`bilinmeyen model: ${id}`);
  return o;
}

function config(env) {
  const key = (env.OPEN_METEO_API_KEY || '').trim() || null;
  const num = (v, d) => (v && Number.isFinite(+v) && +v > 0 ? +v : d);
  return {
    key,
    fcUrl: key ? 'https://customer-api.open-meteo.com/v1/forecast' : 'https://api.open-meteo.com/v1/forecast',
    maUrl: key ? 'https://customer-marine-api.open-meteo.com/v1/marine' : 'https://marine-api.open-meteo.com/v1/marine',
    day: num(env.DAILY_BUDGET, key ? 1e9 : 9500),
    hour: num(env.HOUR_CAP, key ? 1e9 : 4500),
    minute: num(env.MINUTE_CAP, key ? 1e9 : 550),
    chunk: num(env.CHUNK, 500),
    gfsAlternate: env.GFS_ALTERNATE || 'auto',
    prevBase: (env.PREV_BASE_URL || '').trim(),
  };
}

// --- Kota: kayan pencereler (dakika / saat) + çalıştırma bütçesi ---
class Throttle {
  constructor(cfg, sleep, now = Date.now) { Object.assign(this, { cfg, sleep, now }); this.log = []; this.used = 0; }
  async take(n) {
    if (this.used + n > this.cfg.day) throw new BudgetError(`günlük bütçe aşılacaktı: ${this.used} + ${n} > ${this.cfg.day}`);
    for (;;) {
      const t = this.now();
      this.log = this.log.filter((e) => t - e.t < 3600e3);
      const inMin = this.log.filter((e) => t - e.t < 60e3);
      const m = inMin.reduce((s, e) => s + e.n, 0), h = this.log.reduce((s, e) => s + e.n, 0);
      let wait = 0;
      if (m > 0 && m + n > this.cfg.minute) wait = Math.max(wait, inMin[0].t + 60e3 - t + 2000);
      if (h > 0 && h + n > this.cfg.hour) wait = Math.max(wait, this.log[0].t + 3600e3 - t + 2000);
      if (wait <= 0) break;
      log(`kota bekleme ${Math.ceil(wait / 1000)} sn (son dk ${m}, son saat ${h}, istek ${n})`);
      await this.sleep(Math.min(wait, 300e3));
    }
    this.log.push({ t: this.now(), n });
    this.used += n;
  }
}

function reasonOf(txt) {
  try { return JSON.parse(txt).reason || txt.slice(0, 200); } catch { return txt.slice(0, 200); }
}

async function post(ctx, url, pts, params) {
  const body = new URLSearchParams({
    latitude: pts.map((p) => p[0].toFixed(2)).join(','),
    longitude: pts.map((p) => p[1].toFixed(2)).join(','),
    ...params,
    ...(ctx.cfg.key ? { apikey: ctx.cfg.key } : {}),
  });
  for (let attempt = 1; ; attempt++) {
    await ctx.throttle.take(pts.length);
    let r, txt;
    try {
      r = await ctx.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(180e3) });
      txt = await r.text();
    } catch (e) {
      if (attempt >= 5) throw new FatalError(`ağ hatası: ${e.message}`);
      log(`ağ hatası (${e.message}), ${30 * attempt} sn sonra yeniden`);
      await ctx.sleep(30e3 * attempt);
      continue;
    }
    if (r.ok) {
      const j = JSON.parse(txt), arr = Array.isArray(j) ? j : [j];
      if (arr.length !== pts.length) throw new FatalError(`yanıt sayısı ${arr.length} ≠ ${pts.length}`);
      return arr;
    }
    const reason = reasonOf(txt);
    if (r.status === 429) {
      if (/daily/i.test(reason)) throw new DailyLimitError(`Open-Meteo günlük sınırı: ${reason}`);
      if (attempt >= 8) throw new FatalError(`429 sürüyor: ${reason}`);
      const wait = /hour/i.test(reason) ? 600e3 : 65e3 * Math.min(attempt, 3);
      log(`429 (${reason}), ${wait / 1000} sn bekleniyor`);
      await ctx.sleep(wait);
      continue;
    }
    if (r.status >= 500 && attempt < 5) {
      log(`HTTP ${r.status}, ${30 * attempt} sn sonra yeniden`);
      await ctx.sleep(30e3 * attempt);
      continue;
    }
    throw new FatalError(`HTTP ${r.status}: ${reason}`);
  }
}

async function fetchAll(ctx, url, pts, params, label) {
  const out = [];
  for (let k = 0; k < pts.length; k += ctx.cfg.chunk) {
    const part = pts.slice(k, k + ctx.cfg.chunk);
    out.push(...(await post(ctx, url, part, params)));
    log(`${label}: ${Math.min(k + part.length, pts.length)}/${pts.length} nokta (toplam çağrı ${ctx.throttle.used})`);
  }
  return out;
}

// Model çalıştırma zamanı: Open-Meteo'nun statik meta dosyası (kota dışı, API çağrısı sayılmaz).
async function runMeta(ctx, m) {
  try {
    const r = await ctx.fetch(`https://api.open-meteo.com/data/${m.meta}/static/meta.json`, { signal: AbortSignal.timeout(30e3) });
    if (!r.ok) return {};
    const j = await r.json();
    const t = (x) => (Number.isFinite(x) ? new Date(x * 1000).toISOString() : null);
    return { runInit: t(j.last_run_initialisation_time), runAvailable: t(j.last_run_availability_time) };
  } catch {
    return {};
  }
}

// Saatlik yanıttan 3 saatlik adımlar. Yağış: adımı biten 3 saatin ortalaması (mm/sa, eski dosyayla aynı birim).
function steps(resp, src, times, mean3) {
  const h = resp?.hourly;
  if (!h || !Array.isArray(h.time) || !Array.isArray(h[src])) return times.map(() => null);
  const idx = new Map(h.time.map((t, i) => [t, i])), arr = h[src];
  const at = (t) => { const i = idx.get(t); return i == null ? null : arr[i] ?? null; };
  if (!mean3) return times.map(at);
  return times.map((t) => {
    const v = [at(t - 7200), at(t - 3600), at(t)].filter((x) => x != null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  });
}

function loadPoints(file, nDry) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const { grid: G, nlat, nlon } = c, np = nlat * nlon;
  if (c.mask.length !== np || c.pmask.length !== np) throw new Error('points.json: maske uzunluğu tutmuyor');
  const latlon = (k) => [+(G.latMin + Math.floor(k / nlon) * G.step).toFixed(3), +(G.lonMin + (k % nlon) * G.step).toFixed(3)];
  let pts = [], sea = [];
  for (let k = 0; k < np; k++) {
    if (c.pmask[k] === '1') pts.push(k);
    if (c.mask[k] === '1') sea.push(k);
  }
  if (nDry > 0) { // duman testi: deniz noktalarından eşit aralıklı N nokta
    const pick = [];
    for (let q = 0; q < nDry; q++) pick.push(sea[Math.floor(((q + 0.5) * sea.length) / nDry)]);
    pts = [...new Set(pick)].sort((a, b) => a - b);
    sea = pts.slice();
  }
  return { G, nlat, nlon, np, pts, sea, latlon };
}

// --- Sahte API (ağsız test) ---
function mockFetch(P) {
  const seaSet = new Set(P.sea);
  const key = (la, lo) => Math.round((la - P.G.latMin) / P.G.step) * P.nlon + Math.round((lo - P.G.lonMin) / P.G.step);
  return async (url, opts = {}) => {
    if (url.includes('/static/meta.json')) {
      return new Response(JSON.stringify({ last_run_initialisation_time: 1796947200, last_run_availability_time: 1796961600 }));
    }
    const b = new URLSearchParams(opts.body);
    const lats = b.get('latitude').split(',').map(Number), lons = b.get('longitude').split(',').map(Number);
    const t0 = Date.parse(b.get('start_hour') + 'Z') / 1000, t1 = Date.parse(b.get('end_hour') + 'Z') / 1000;
    const time = [];
    for (let t = t0; t <= t1; t += 3600) time.push(t);
    const vars = b.get('hourly').split(','), icon = b.get('models') === 'icon_eu', marine = url.includes('marine');
    const horizon = time[0] + 2 * 3600 + 114 * 3600; // ICON-EU sahte ufku: 114 sa → 39 adım
    const out = lats.map((la, q) => {
      const lo = lons[q], land = marine && !seaSet.has(key(la, lo));
      const hourly = { time };
      for (const v of vars) {
        hourly[v] = time.map((t, i) => {
          if (land || (icon && t > horizon)) return null;
          const s = Math.sin(la / 3 + lo / 5 + i / 8);
          return +({ wind_speed_10m: 12 + 8 * s, wind_direction_10m: (360 + 40 * i + lo) % 360, wind_gusts_10m: 18 + 9 * s,
            temperature_2m: 14 + 3 * s, precipitation: Math.max(0, s - 0.6), wave_height: 1.2 + s, wave_direction: (300 + 7 * i) % 360,
            wave_period: 6 + s, swell_wave_height: 0.6 + 0.4 * s, swell_wave_direction: 250, swell_wave_period: 9, sea_surface_temperature: 17 + s }[v] ?? 0).toFixed(2);
        });
      }
      return { latitude: la, longitude: lo, elevation: 0, hourly };
    });
    return new Response(JSON.stringify(out.length === 1 ? out[0] : out));
  };
}

// --- Önceki yayından kopya (atlanan model) ---
async function reusePrevious(ctx, id) {
  const base = ctx.cfg.prevBase.endsWith('/') ? ctx.cfg.prevBase : ctx.cfg.prevBase + '/';
  if (!ctx.cfg.prevBase) return null;
  try {
    const man = await (await ctx.fetch(base + 'manifest.json', { signal: AbortSignal.timeout(60e3) })).json();
    const e = man.models?.[id];
    if (!e) return null;
    const bin = Buffer.from(await (await ctx.fetch(base + e.file, { signal: AbortSignal.timeout(120e3) })).arrayBuffer());
    if (sha256(bin) !== e.sha256) return null;
    readRhg1(bin);
    return { entry: { ...e, reused_from_previous: true }, bin };
  } catch (err) {
    log(`önceki ${id} alınamadı: ${err.message}`);
    return null;
  }
}

function writeAtomic(outDir, files) {
  fs.mkdirSync(outDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(outDir, '.tmp-'));
  try {
    const stage = path.join(tmp, 'latest');
    fs.mkdirSync(stage);
    for (const [name, buf] of Object.entries(files)) fs.writeFileSync(path.join(stage, name), buf);
    const dest = path.join(outDir, 'latest'), old = path.join(tmp, 'old');
    if (fs.existsSync(dest)) fs.renameSync(dest, old);
    try {
      fs.renameSync(stage, dest);
    } catch (e) {
      if (fs.existsSync(old)) fs.renameSync(old, dest);
      throw e;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function run(opts, env = process.env, deps = {}) {

  const cfg = config(env);
  const P = loadPoints(opts.pointsFile, opts.points);
  const ctx = {
    cfg,
    fetch: deps.fetch || (opts.mock ? mockFetch(P) : fetch),
  };
  // Sahte kipte sanal saat: beklemeler anında geçer, süre hesabı yine gerçekçi kalır (beklenen çalışma süresi).
  let vt = Date.now();
  ctx.now = deps.now || (opts.mock ? () => vt : Date.now);
  ctx.sleep = deps.sleep || (opts.mock ? async (ms) => { vt += ms; } : (ms) => new Promise((r) => setTimeout(r, ms)));
  ctx.throttle = new Throttle(cfg, ctx.sleep, ctx.now);
  const started = ctx.now();

  const t0 = opts.start ? Math.floor(Date.parse(opts.start) / 1000) : Math.floor(Date.now() / 86400e3) * 86400; // bugünün 00Z'si
  if (!Number.isFinite(t0)) throw new Error('--start okunamadı');
  const times = Array.from({ length: STEPS }, (_, s) => t0 + s * STEP_H * 3600);
  const tLast = times[STEPS - 1];

  // Plan ve bütçe
  let models = MODELS.filter((m) => opts.models.includes(m.id));
  const plan = () => models.length * P.pts.length + P.sea.length;
  const dayOdd = Math.floor(t0 / 86400) % 2 === 1;
  let skipped = [];
  if (cfg.gfsAlternate === 'always' || (cfg.gfsAlternate === 'auto' && plan() > cfg.day)) {
    if (dayOdd && models.some((m) => m.id === 'gfs')) {
      skipped = ['gfs'];
      models = models.filter((m) => m.id !== 'gfs');
      log('GFS bugün atlanıyor (gün aşırı kuralı), önceki yayın kopyalanacak');
    }
  }
  log(`noktalar: atmosfer ${P.pts.length}, deniz ${P.sea.length} / ${P.np}; modeller ${models.map((m) => m.id).join(',')}; ` +
    `planlanan çağrı ${plan()} (bütçe ${cfg.day}); saatler ${iso(times[0])} – ${iso(tLast)} UTC; ${cfg.key ? 'API anahtarı (customer-api)' : 'ücretsiz API'}`);
  if (plan() > cfg.day) throw new BudgetError(`planlanan ${plan()} çağrı günlük bütçeyi (${cfg.day}) aşıyor`);

  // 1) Marine (modelden bağımsız, bir kez)
  const maRaw = await fetchAll(ctx, cfg.maUrl, P.sea.map(P.latlon), {
    hourly: SEA.map((s) => s[1]).join(','), timeformat: 'unixtime', timezone: 'GMT', start_hour: iso(times[0]), end_hour: iso(tLast) }, 'marine');
  const seaVals = new Map(); // k → { key: [STEPS] }
  maRaw.forEach((r, q) => {
    const v = {};
    for (const [key, src] of SEA) v[key] = steps(r, src, times, false);
    if (v.wh.some((x) => x != null) || v.sst.some((x) => x != null)) seaVals.set(P.sea[q], v); // dolu → deniz
  });
  const seaOut = [...seaVals.keys()].sort((a, b) => a - b);
  const maskStr = (() => { const m = new Uint8Array(P.np); for (const k of seaOut) m[k] = 1; return Array.from(m).join(''); })();
  const pmaskStr = (() => { const m = new Uint8Array(P.np); for (const k of P.pts) m[k] = 1; return Array.from(m).join(''); })();

  // 2) Modeller
  const files = {}, manifestModels = {};
  for (const m of models) {
    const meta = await runMeta(ctx, m);
    const fcRaw = await fetchAll(ctx, cfg.fcUrl, P.pts.map(P.latlon), {
      hourly: ATM.map((a) => a[1]).join(','), models: m.api, wind_speed_unit: 'kn', cell_selection: 'sea',
      timeformat: 'unixtime', timezone: 'GMT', start_hour: iso(times[0] - 2 * 3600), end_hour: iso(tLast) }, m.id);
    const full = {};
    for (const [key] of ATM) full[key] = new Int16Array(STEPS * P.np).fill(NODATA);
    fcRaw.forEach((r, q) => {
      const k = P.pts[q];
      for (const [key, src, scale] of ATM) {
        steps(r, src, times, key === 'pr').forEach((x, s) => { if (x != null) full[key][s * P.np + k] = q16(x * scale); });
      }
    });
    // Ufuk: noktaların en az yarısında rüzgâr olan son adım (ICON-EU ~5 gün; sonrası kesilir).
    let nt = 0;
    for (let s = 0; s < STEPS; s++) {
      let c = 0;
      for (const k of P.pts) if (full.ws[s * P.np + k] !== NODATA) c++;
      if (c * 2 >= P.pts.length) nt = s + 1;
    }
    if (nt === 0) throw new FatalError(`${m.id}: hiç rüzgâr verisi yok`);
    const blocks = ATM.map(([key]) => full[key].subarray(0, nt * P.np));
    for (const [key, , scale] of SEA) {
      const a = new Int16Array(nt * seaOut.length).fill(NODATA);
      seaOut.forEach((k, q) => seaVals.get(k)[key].forEach((x, s) => { if (s < nt && x != null) a[s * seaOut.length + q] = q16(x * scale); }));
      blocks.push(a);
    }
    const header = {
      v: 1, fv: FORMAT_VERSION, fetchedAt: Date.now(), source: 'Open-Meteo (CC BY 4.0)', attribution: ATTRIBUTION,
      windModel: m.windModel, waveModel: 'MFWAM (Météo-France)', sstModel: 'Mercator (Météo-France)',
      grid: P.G, nlat: P.nlat, nlon: P.nlon, nt, ns: seaOut.length, stepHours: STEP_H, horizonHours: (nt - 1) * STEP_H,
      times: times.slice(0, nt), vars: [...ATM, ...SEA].map(([k, , scale], i) => ({ k, atm: i < ATM.length, scale })),
      precipitation: 'mm/sa, adımı biten 3 saatin ortalaması',
      model: { id: m.id, apiModel: m.api, name: m.name, resolution: m.resolution, runInit: meta.runInit ?? null, runAvailable: meta.runAvailable ?? null },
      calls: { forecast: P.pts.length, marine: P.sea.length },
      npts: P.pts.length, pmask: pmaskStr, mask: maskStr,
    };
    const bin = encodeRhg1(header, blocks);
    readRhg1(bin); // kendi okuyucumuzla doğrula
    const gz = zlib.gzipSync(bin, { level: 9 });
    files[`${m.id}.bin`] = bin;
    files[`${m.id}.bin.gz`] = gz;
    manifestModels[m.id] = {
      file: `${m.id}.bin`, size: bin.length, sha256: sha256(bin), gz: { file: `${m.id}.bin.gz`, size: gz.length, sha256: sha256(gz) },
      api_model: m.api, name: m.name, run_time: meta.runInit ?? null, run_available: meta.runAvailable ?? null,
      generated_at: new Date().toISOString(), start: new Date(times[0] * 1000).toISOString(), step_hours: STEP_H, steps: nt,
      horizon_hours: (nt - 1) * STEP_H, truncated: nt < STEPS, points: P.pts.length, sea_points: seaOut.length,
      attribution: ATTRIBUTION, format: 'RHG1', format_version: FORMAT_VERSION,
    };
    log(`${m.id}: ${nt} adım (${(nt - 1) * STEP_H} sa${nt < STEPS ? ', model ufku nedeniyle kesildi' : ''}), ${(bin.length / 1024) | 0} KB, gz ${(gz.length / 1024) | 0} KB, run ${meta.runInit ?? '?'}`);
  }
  for (const id of skipped) {
    const prev = await reusePrevious(ctx, id);
    if (prev) {
      files[`${id}.bin`] = prev.bin;
      files[`${id}.bin.gz`] = zlib.gzipSync(prev.bin, { level: 9 });
      manifestModels[id] = { ...prev.entry, gz: { file: `${id}.bin.gz`, size: files[`${id}.bin.gz`].length, sha256: sha256(files[`${id}.bin.gz`]) } };
    } else log(`UYARI: ${id} bu yayında yok (önceki yayın alınamadı); uygulama gömülü demoya döner`);
  }

  const manifest = {
    format: 'RHG1', format_version: FORMAT_VERSION, generated_at: new Date().toISOString(), attribution: ATTRIBUTION,
    license: { data: 'CC BY 4.0 (Open-Meteo.com)', code: 'MIT' },
    grid: { ...P.G, nlat: P.nlat, nlon: P.nlon },
    points: { total: P.np, atmosphere: P.pts.length, sea: seaOut.length, dry_run: opts.points > 0 },
    step_hours: STEP_H,
    marine: { models: 'MFWAM (dalga/swell), Mercator (SST) – Météo-France', points: P.sea.length },
    calls: { planned: plan(), used: ctx.throttle.used, api: cfg.key ? 'customer' : 'free' },
    duration_s: Math.round((ctx.now() - started) / 1000),
    models: manifestModels,
  };
  files['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 1) + '\n');
  writeAtomic(opts.out, files);
  const idx = path.join(opts.out, 'index.html');
  fs.writeFileSync(idx, `<!doctype html><meta charset="utf-8"><title>rotahava-veri</title>` +
    `<p>RotaHava harita ızgaraları: <a href="latest/manifest.json">latest/manifest.json</a></p><p>Veri: ${ATTRIBUTION}</p>\n`);
  log(`BİTTİ: ${Object.keys(manifestModels).join(', ')} → ${path.join(opts.out, 'latest')}; çağrı ${ctx.throttle.used}; süre ${manifest.duration_s} sn`);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  run(opts).catch((e) => {
    const code = Number.isInteger(e.code) ? e.code : 1;
    console.error(`DUR (${code}): ${e.message}. dist/latest değişmedi.`);
    process.exit(code);
  });
}
