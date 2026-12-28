#!/usr/bin/env node
// RotaHava veri hattı: Open-Meteo → dist/latest/{ecmwf,icon,icon13,gfs}.bin (RHG1) + manifest.json
// Node 20+, npm bağımlılığı yok (yerleşik fetch, zlib, crypto).
//
// Kullanım:
//   node scripts/build.mjs                    tam çalıştırma (config/points.json, marine + 4 model)
//   node scripts/build.mjs --points 5         duman testi: yalnız 5 nokta (≤ 20 çağrı)
//   node scripts/build.mjs --mock             ağsız sahte veri (testler için, sanal saat)
// Seçenekler: --out <klasör> (dist) · --points-file <json> · --start 2026-12-11T00:00Z · --models ecmwf,icon
//
// Sıra: marine → ECMWF → ICON-EU → ICON 13 km → GFS. Biten her model hemen yayına hazırdır. Bütçe, süre ya da
// ağ sorunu yüzünden yetişmeyen model, önceki yayından (PREV_BASE_URL) aynen kopyalanır.
// manifest.json'da her model için `status`: "yeni" (bu çalıştırma) | "önceki" (önceki yayın) | "yok".
// En az bir model "yeni" ise yayın yapılır ve çıkış kodu 0'dır.
//
// Ortam değişkenleri:
//   OPEN_METEO_API_KEY  doluysa customer-api.open-meteo.com + &apikey= (ücretli plan, kod değişmeden).
//   PREV_BASE_URL       önceki yayın, ör. https://ugurraydemir-ux.github.io/rotahava-veri/latest/
//   DAILY_BUDGET (9800) HOUR_CAP (4800) MINUTE_CAP (550) CHUNK (250)  – kota (çağrı = konum).
//   RUN_DEADLINE_MIN (165) bu süreden sonra yeni istek atılmaz, bitenler yayınlanır.
//   KIYI (ücretli planda açık) 1 → kıyı ızgarası da üretilir: <model>_kiyi.bin (config/kiyi_points.json)
//   GFS_ALTERNATE       auto (bütçe yetmezse tek günlerde GFS atlanır) | always | never
//
// Çıkış kodları: 0 tamam (kısmi olabilir) · 1 beklenmeyen hata · 2 API hatası · 3 Open-Meteo günlük
// sınırı · 4 bütçe · 5 süre. 0 dışındaki durumlarda dist/latest DEĞİŞMEZ (hiç yeni model yoksa).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { encodeRhg1, readRhg1, NODATA } from './rhg1.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ATTRIBUTION = 'Open-Meteo.com (CC BY 4.0) · ECMWF, DWD, NOAA, Météo-France';
export const FORMAT_VERSION = 2;
const STEP_H = 3, STEPS = 80; // 10 gün, 3 saatlik (modelin ufku kısaysa orada kesilir)
const KIYI_STEPS = 40; // kıyı ayrıntısı ilk 5 gün: sonrasında 0,1° ayrıntı anlamlı değil, dosya küçük kalsın
const NET_TRIES = 3; // ağ hatası / 5xx: en çok 3 deneme, üstel geri çekilme (30 sn, 60 sn)
const FETCH_TIMEOUT_MS = 180e3;

// Öncelik sırası: ECMWF varsayılan model, önce o çekilir.
const MODELS = [
  { id: 'ecmwf', api: 'ecmwf_ifs', meta: 'ecmwf_ifs', name: 'ECMWF IFS', windModel: 'ECMWF IFS 9 km', resolution: '9 km (O1280)' },
  { id: 'icon', api: 'icon_eu', meta: 'dwd_icon_eu', name: 'ICON-EU (DWD)', windModel: 'ICON-EU 7 km', resolution: '7 km (0,0625°)' },
  { id: 'icon13', api: 'icon_global', meta: 'dwd_icon', name: 'ICON (DWD)', windModel: 'ICON 13 km', resolution: '13 km (küresel)' },
  { id: 'gfs', api: 'gfs_global', meta: 'ncep_gfs025', name: 'GFS (NOAA NCEP)', windModel: 'GFS 0,25°', resolution: '0,25° (~27 km)' },
];
// Kıyı ızgarası (0,1°) bu modeller için üretilir: çözünürlüğü 0,5°'den çok daha ince olanlar.
const KIYI_MODELS = ['ecmwf', 'icon'];
// [anahtar, Open-Meteo değişkeni, ölçek]
const ATM = [['ws', 'wind_speed_10m', 10], ['wd', 'wind_direction_10m', 1], ['wg', 'wind_gusts_10m', 10], ['ta', 'temperature_2m', 10], ['pr', 'precipitation', 10]];
const SEA = [['wh', 'wave_height', 100], ['wd2', 'wave_direction', 1], ['wp', 'wave_period', 10], ['sh', 'swell_wave_height', 100],
  ['sd', 'swell_wave_direction', 1], ['sp', 'swell_wave_period', 10], ['sst', 'sea_surface_temperature', 10]];

class FatalError extends Error { code = 2; }
class DailyLimitError extends Error { code = 3; }
class BudgetError extends Error { code = 4; }
class DeadlineError extends Error { code = 5; }
const STOPS = [DailyLimitError, BudgetError, DeadlineError]; // bunlardan sonra yeni model başlatılmaz

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const iso = (t) => new Date(t * 1000).toISOString().slice(0, 16);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const q16 = (x) => Math.max(-32767, Math.min(32767, Math.round(x)));

function parseArgs(argv) {
  const o = { points: 0, mock: false, out: path.join(ROOT, 'dist'), pointsFile: path.join(ROOT, 'config', 'points.json'), kiyiFile: path.join(ROOT, 'config', 'kiyi_points.json'), start: null, models: MODELS.map((m) => m.id) };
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
    day: num(env.DAILY_BUDGET, key ? 1e9 : 9800),
    hour: num(env.HOUR_CAP, key ? 1e9 : 4800),
    minute: num(env.MINUTE_CAP, key ? 1e9 : 550),
    chunk: num(env.CHUNK, 250),
    deadlineMin: num(env.RUN_DEADLINE_MIN, 165),
    kiyi: env.KIYI ? env.KIYI === '1' : !!key,
    gfsAlternate: env.GFS_ALTERNATE || 'auto',
    prevBase: (env.PREV_BASE_URL || '').trim(),
  };
}

// --- Kota (kayan dakika/saat pencereleri) + çalıştırma bütçesi + süre sınırı ---
// Muhasebe: gönderilen her istek konum sayısı kadar sayılır (ağ hatası dahil: sunucu işlemiş olabilir);
// 429 yanıtı Open-Meteo'da reddedildiği için geri alınır.
class Throttle {
  constructor(ctx) { this.ctx = ctx; this.log = []; this.used = 0; }
  async take(n) {
    const { cfg } = this.ctx;
    if (this.used + n > cfg.day) throw new BudgetError(`günlük bütçe aşılacaktı: ${this.used} + ${n} > ${cfg.day}`);
    for (;;) {
      const t = this.ctx.now();
      this.log = this.log.filter((e) => t - e.t < 3600e3);
      const inMin = this.log.filter((e) => t - e.t < 60e3);
      const m = inMin.reduce((s, e) => s + e.n, 0), h = this.log.reduce((s, e) => s + e.n, 0);
      let wait = 0;
      if (m > 0 && m + n > cfg.minute) wait = Math.max(wait, inMin[0].t + 60e3 - t + 2000);
      if (h > 0 && h + n > cfg.hour) {
        // Yeterince eski kayıt düşene kadar bekle.
        let free = h + n - cfg.hour, i = 0;
        while (free > 0 && i < this.log.length) free -= this.log[i++].n;
        wait = Math.max(wait, this.log[i - 1].t + 3600e3 - t + 2000);
      }
      if (wait <= 0) break;
      log(`kota bekleme ${Math.ceil(wait / 1000)} sn (son dk ${m}, son saat ${h}, istek ${n})`);
      await this.ctx.wait(wait);
    }
    this.log.push({ t: this.ctx.now(), n });
    this.used += n;
  }
  refund(n) {
    this.used -= n;
    const e = this.log.at(-1);
    if (e) e.n = Math.max(0, e.n - n);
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
  }).toString();
  let netTries = 0, rateTries = 0;
  for (;;) {
    await ctx.throttle.take(pts.length);
    let r, txt;
    try {
      r = await ctx.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      txt = await r.text();
    } catch (e) {
      if (++netTries >= NET_TRIES) throw new FatalError(`ağ hatası ${NET_TRIES} kez: ${e.message}`);
      const wait = 30e3 * 2 ** (netTries - 1);
      log(`ağ hatası (${e.message}), ${wait / 1000} sn sonra yeniden (${netTries}/${NET_TRIES})`);
      await ctx.wait(wait);
      continue;
    }
    if (r.ok) {
      const j = JSON.parse(txt), arr = Array.isArray(j) ? j : [j];
      if (arr.length !== pts.length) throw new FatalError(`yanıt sayısı ${arr.length} ≠ ${pts.length}`);
      return arr;
    }
    const reason = reasonOf(txt);
    if (r.status === 429) {
      ctx.throttle.refund(pts.length);
      if (/daily/i.test(reason)) throw new DailyLimitError(`Open-Meteo günlük sınırı: ${reason}`);
      if (++rateTries >= 8) throw new FatalError(`429 sürüyor: ${reason}`);
      const wait = /hour/i.test(reason) ? 600e3 : 65e3 * Math.min(rateTries, 3);
      log(`429 (${reason}), ${wait / 1000} sn bekleniyor`);
      await ctx.wait(wait);
      continue;
    }
    if (r.status >= 500 && ++netTries < NET_TRIES) {
      const wait = 30e3 * 2 ** (netTries - 1);
      log(`HTTP ${r.status}, ${wait / 1000} sn sonra yeniden (${netTries}/${NET_TRIES})`);
      await ctx.wait(wait);
      continue;
    }
    throw new FatalError(`HTTP ${r.status}: ${reason}`);
  }
}

async function fetchAll(ctx, url, pts, params, label) {
  const out = [];
  for (let k = 0; k < pts.length; k += ctx.cfg.chunk) {
    if (ctx.now() > ctx.deadline) throw new DeadlineError(`süre sınırı (${ctx.cfg.deadlineMin} dk) doldu`);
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
  return { G, nlat, nlon, np, pts, sea, latlon, agirlik: c.agirlik };
}

// --- Sahte API (ağsız test) ---
// MOCK_FAIL_EVERY=n   her n. POST'ta "fetch failed" (ağ kopması benzetimi)
// MOCK_FAIL_MODEL=id  o modelin tüm istekleri ağ hatası verir
// MOCK_PREV_DIR=dir   PREV_BASE_URL altındaki dosyalar bu klasörden okunur (önceki yayın benzetimi)
function mockFetch(P, cfg, env) {
  const seaSet = new Set(P.sea);
  const key = (la, lo) => Math.round((la - P.G.latMin) / P.G.step) * P.nlon + Math.round((lo - P.G.lonMin) / P.G.step);
  const failEvery = +env.MOCK_FAIL_EVERY || 0, failModel = env.MOCK_FAIL_MODEL || '', prevDir = env.MOCK_PREV_DIR || '';
  let posts = 0;
  return async (url, opts = {}) => {
    if (cfg.prevBase && url.startsWith(cfg.prevBase)) {
      const f = path.join(prevDir, url.slice(cfg.prevBase.length));
      if (!prevDir || !fs.existsSync(f)) return new Response('yok', { status: 404 });
      return new Response(fs.readFileSync(f));
    }
    if (url.includes('/static/meta.json')) {
      return new Response(JSON.stringify({ last_run_initialisation_time: 1796947200, last_run_availability_time: 1796961600 }));
    }
    const b = new URLSearchParams(opts.body);
    posts++;
    if ((failEvery && posts % failEvery === 0) || (failModel && b.get('models') === MODELS.find((m) => m.id === failModel)?.api)) {
      throw new TypeError('fetch failed');
    }
    const lats = b.get('latitude').split(',').map(Number), lons = b.get('longitude').split(',').map(Number);
    const t0 = Date.parse(b.get('start_hour') + 'Z') / 1000, t1 = Date.parse(b.get('end_hour') + 'Z') / 1000;
    const time = [];
    for (let t = t0; t <= t1; t += 3600) time.push(t);
    const mods = (b.get('models') ?? '').split(','), vars = b.get('hourly').split(','), icon = b.get('models') === 'icon_eu', marine = url.includes('marine');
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
      // Birden çok model: alan adları model ekiyle gelir.
      if (mods.length > 1) for (const v of vars) { for (const m of mods) hourly[`${v}_${m}`] = hourly[v]; delete hourly[v]; }
      return { latitude: la, longitude: lo, elevation: 0, hourly };
    });
    return new Response(JSON.stringify(out.length === 1 ? out[0] : out));
  };
}

// --- Önceki yayından kopya (yetişmeyen / atlanan model) ---
async function reusePrevious(ctx, id) {
  if (!ctx.cfg.prevBase) return null;
  const base = ctx.cfg.prevBase.endsWith('/') ? ctx.cfg.prevBase : ctx.cfg.prevBase + '/';
  try {
    const mr = await ctx.fetch(base + 'manifest.json', { signal: AbortSignal.timeout(60e3) });
    if (!mr.ok) return null;
    const e = (await mr.json()).models?.[id];
    if (!e || e.status === 'yok' || !e.file) return null;
    const br = await ctx.fetch(base + e.file, { signal: AbortSignal.timeout(120e3) });
    if (!br.ok) return null;
    const bin = Buffer.from(await br.arrayBuffer());
    if (sha256(bin) !== e.sha256) return null;
    readRhg1(bin);
    // Kıyı ızgarası aynı çalıştırmaya ait: o da kopyalanır; bozuksa yalnız kıyı düşer.
    let kiyiBin = null;
    if (e.kiyi?.file) {
      const kr = await ctx.fetch(base + e.kiyi.file, { signal: AbortSignal.timeout(120e3) });
      const kb = kr.ok ? Buffer.from(await kr.arrayBuffer()) : null;
      if (kb && sha256(kb) === e.kiyi.sha256) kiyiBin = kb;
    }
    return { entry: e, bin, kiyiBin };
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
  const ctx = { cfg };
  // Sahte kipte sanal saat: beklemeler anında geçer, süre hesabı yine gerçekçidir.
  let vt = Date.now();
  ctx.now = deps.now || (opts.mock ? () => vt : Date.now);
  const sleep = deps.sleep || (opts.mock ? async (ms) => { vt += ms; } : (ms) => new Promise((r) => setTimeout(r, ms)));
  ctx.fetch = deps.fetch || (opts.mock ? mockFetch(P, cfg, env) : fetch);
  const started = ctx.now();
  ctx.deadline = started + cfg.deadlineMin * 60e3;
  // Süre sınırını aşacak bekleme yapılmaz: hemen durulur, bitenler yayınlanır.
  ctx.wait = async (ms) => {
    if (ctx.now() + ms > ctx.deadline) throw new DeadlineError(`süre sınırı (${cfg.deadlineMin} dk): ${Math.ceil(ms / 1000)} sn bekleme sığmıyor`);
    await sleep(ms);
  };
  ctx.throttle = new Throttle(ctx);

  const t0 = opts.start ? Math.floor(Date.parse(opts.start) / 1000) : Math.floor(Date.now() / 86400e3) * 86400; // bugünün 00Z'si
  if (!Number.isFinite(t0)) throw new Error('--start okunamadı');
  const times = Array.from({ length: STEPS }, (_, s) => t0 + s * STEP_H * 3600);
  const tLast = times[STEPS - 1];

  // Plan ve bütçe
  const wanted = MODELS.filter((m) => opts.models.includes(m.id));
  let models = wanted.slice();
  const plan = () => models.length * P.pts.length + P.sea.length;
  const dayOdd = Math.floor(t0 / 86400) % 2 === 1;
  if (cfg.gfsAlternate === 'always' || (cfg.gfsAlternate === 'auto' && plan() > cfg.day)) {
    if (dayOdd && models.some((m) => m.id === 'gfs')) {
      models = models.filter((m) => m.id !== 'gfs');
      log('GFS bugün atlanıyor (gün aşırı kuralı), önceki yayın kopyalanacak');
    }
  }
  log(`noktalar: atmosfer ${P.pts.length}, deniz ${P.sea.length} / ${P.np}; sıra marine → ${models.map((m) => m.id).join(' → ')}; ` +
    `planlanan çağrı ${plan()} (bütçe ${cfg.day}, saatlik ${cfg.hour}, istek başına ${cfg.chunk}); süre sınırı ${cfg.deadlineMin} dk; ` +
    `saatler ${iso(times[0])} – ${iso(tLast)} UTC; ${cfg.key ? 'API anahtarı (customer-api)' : 'ücretsiz API'}`);

  // 1) Marine (modelden bağımsız, bir kez). Olmadan hiçbir model dosyası kurulamaz.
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

  async function buildModel(m) {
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
    log(`${m.id}: ${nt} adım (${(nt - 1) * STEP_H} sa${nt < STEPS ? ', model ufku nedeniyle kesildi' : ''}), ${(bin.length / 1024) | 0} KB, run ${meta.runInit ?? '?'}`);
    return {
      bin,
      entry: {
        api_model: m.api, name: m.name, run_time: meta.runInit ?? null, run_available: meta.runAvailable ?? null,
        generated_at: new Date().toISOString(), start: new Date(times[0] * 1000).toISOString(), step_hours: STEP_H, steps: nt,
        horizon_hours: (nt - 1) * STEP_H, truncated: nt < STEPS, points: P.pts.length, sea_points: seaOut.length,
      },
    };
  }

  // Tek istekte iki model (5 × 2 = 10 değişken): Open-Meteo'da konum başına 1 çağrı sayılır.
  async function buildKiyi(done) {
    const K = loadPoints(opts.kiyiFile, 0);
    const list = KIYI_MODELS.map((id) => MODELS.find((m) => m.id === id)).filter((m) => done.get(m.id)?.status === 'yeni');
    if (!list.length) return;
    const kt = times.slice(0, KIYI_STEPS);
    const time = { timeformat: 'unixtime', timezone: 'GMT', end_hour: iso(kt.at(-1)) };
    const ma = await fetchAll(ctx, cfg.maUrl, K.sea.map(K.latlon), { hourly: SEA.map((s) => s[1]).join(','), start_hour: iso(times[0]), ...time }, 'kıyı marine');
    const fc = await fetchAll(ctx, cfg.fcUrl, K.pts.map(K.latlon), {
      hourly: ATM.map((a) => a[1]).join(','), models: list.map((m) => m.api).join(','), wind_speed_unit: 'kn', cell_selection: 'sea',
      start_hour: iso(times[0] - 2 * 3600), ...time }, 'kıyı rüzgâr');
    const seaBlocks = SEA.map(([, src, scale]) => {
      const a = new Int16Array(kt.length * K.sea.length).fill(NODATA);
      ma.forEach((r, q) => steps(r, src, kt, false).forEach((x, s) => { if (x != null) a[s * K.sea.length + q] = q16(x * scale); }));
      return a;
    });
    const str = (a) => { const m = new Uint8Array(K.np); for (const k of a) m[k] = 1; return Array.from(m).join(''); };
    for (const m of list) {
      const d = done.get(m.id), nt = Math.min(d.entry.steps, kt.length);
      const blocks = ATM.map(([key, src, scale]) => {
        const a = new Int16Array(nt * K.np).fill(NODATA), name = list.length > 1 ? `${src}_${m.api}` : src;
        fc.forEach((r, q) => steps(r, name, kt, key === 'pr').forEach((x, s) => { if (s < nt && x != null) a[s * K.np + K.pts[q]] = q16(x * scale); }));
        return a;
      });
      const dolu = K.pts.filter((k) => blocks[0][k] !== NODATA).length;
      if (dolu * 2 < K.pts.length) { log(`UYARI: ${m.id} kıyı ızgarası boş (${dolu}/${K.pts.length})`); continue; }
      const header = {
        v: 1, fv: FORMAT_VERSION, fetchedAt: Date.now(), source: 'Open-Meteo (CC BY 4.0)', attribution: ATTRIBUTION,
        windModel: m.windModel, waveModel: 'MFWAM (Météo-France)', sstModel: 'Mercator (Météo-France)',
        grid: K.G, nlat: K.nlat, nlon: K.nlon, nt, ns: K.sea.length, stepHours: STEP_H, horizonHours: (nt - 1) * STEP_H,
        times: times.slice(0, nt), vars: [...ATM, ...SEA].map(([k, , scale], i) => ({ k, atm: i < ATM.length, scale })),
        model: { id: m.id, apiModel: m.api, name: m.name, resolution: m.resolution, runInit: d.entry.run_time ?? null },
        npts: K.pts.length, pmask: str(K.pts), mask: str(K.sea), agirlik: K.agirlik,
      };
      d.kiyiBin = encodeRhg1(header, [...blocks, ...seaBlocks.map((b) => b.subarray(0, nt * K.sea.length))]);
      readRhg1(d.kiyiBin);
      log(`${m.id} kıyı: ${K.pts.length} nokta, ${(d.kiyiBin.length / 1024) | 0} KB`);
    }
  }

  // 2) Modeller: biten her model hemen yayına hazır (bellekte); durdurucu hata sonrası yenisi başlatılmaz.
  const done = new Map(); // id → { status, bin, entry, reason? }
  let stop = null;
  const failed = {};
  for (const m of models) {
    if (stop) break;
    if (ctx.throttle.used + P.pts.length > cfg.day) { // yarım kalacak modele çağrı harcama
      stop = new BudgetError(`${m.id} için bütçe yetmiyor: ${ctx.throttle.used} + ${P.pts.length} > ${cfg.day}`);
      break;
    }
    try {
      const r = await buildModel(m);
      done.set(m.id, { status: 'yeni', ...r });
    } catch (e) {
      if (STOPS.some((E) => e instanceof E)) stop = e;
      else if (e instanceof FatalError) { failed[m.id] = e.message; log(`${m.id} alınamadı: ${e.message}; sıradaki modele geçiliyor`); }
      else throw e;
    }
  }
  if (stop) log(`DURDU: ${stop.message}. Bitenler yayınlanacak, kalanlar önceki yayından.`);

  // 3) Yetişmeyenler: önceki yayından aynen, o da yoksa "yok".
  for (const m of wanted) {
    if (done.has(m.id)) continue;
    const reason = failed[m.id] || (models.includes(m) ? stop?.message || 'başlatılamadı' : 'gün aşırı kuralı (GFS)');
    const prev = await reusePrevious(ctx, m.id);
    if (prev) {
      done.set(m.id, { status: 'önceki', bin: prev.bin, kiyiBin: prev.kiyiBin, entry: prev.entry, reason });
      log(`${m.id}: önceki yayın kullanılıyor (run ${prev.entry.run_time ?? '?'})`);
    } else {
      done.set(m.id, { status: 'yok', reason });
      log(`UYARI: ${m.id} bu yayında yok (${reason}); uygulama gömülü veriye döner`);
    }
  }
  // 3b) Kıyı ızgarası: hata olursa yalnız bu ek düşer, genel ızgaralar yine yayınlanır.
  if (cfg.kiyi && opts.points === 0 && !stop) {
    try {
      await buildKiyi(done);
    } catch (e) {
      log(`UYARI: kıyı ızgarası üretilemedi: ${e.message}`);
    }
  }
  const fresh = [...done.values()].filter((d) => d.status === 'yeni').length;
  if (fresh === 0) throw stop || new FatalError(`hiçbir model üretilemedi: ${JSON.stringify(failed)}`);

  // 4) Yazım
  const files = {}, manifestModels = {};
  for (const m of wanted) {
    const d = done.get(m.id);
    if (d.status === 'yok') {
      manifestModels[m.id] = { status: 'yok', reason: d.reason, name: m.name, api_model: m.api, attribution: ATTRIBUTION, format_version: FORMAT_VERSION };
      continue;
    }
    const gz = zlib.gzipSync(d.bin, { level: 9 });
    files[`${m.id}.bin`] = d.bin;
    files[`${m.id}.bin.gz`] = gz;
    const { gz: _g, status: _s, reason: _r, reused_from_previous: _p, kiyi: _k, ...rest } = d.entry;
    let kiyi;
    if (d.kiyiBin) {
      const kg = zlib.gzipSync(d.kiyiBin, { level: 9 }), f = `${m.id}_kiyi.bin`;
      files[f] = d.kiyiBin;
      files[f + '.gz'] = kg;
      kiyi = { file: f, size: d.kiyiBin.length, sha256: sha256(d.kiyiBin), gz: { file: f + '.gz', size: kg.length, sha256: sha256(kg) } };
    }
    manifestModels[m.id] = {
      status: d.status, ...(d.reason ? { reason: d.reason } : {}),
      file: `${m.id}.bin`, size: d.bin.length, sha256: sha256(d.bin), gz: { file: `${m.id}.bin.gz`, size: gz.length, sha256: sha256(gz) },
      ...rest, ...(kiyi ? { kiyi } : {}), attribution: ATTRIBUTION, format: 'RHG1', format_version: FORMAT_VERSION,
    };
  }
  const manifest = {
    format: 'RHG1', format_version: FORMAT_VERSION, generated_at: new Date().toISOString(), attribution: ATTRIBUTION,
    license: { data: 'CC BY 4.0 (Open-Meteo.com)', code: 'MIT' },
    grid: { ...P.G, nlat: P.nlat, nlon: P.nlon },
    points: { total: P.np, atmosphere: P.pts.length, sea: seaOut.length, dry_run: opts.points > 0 },
    step_hours: STEP_H,
    marine: { models: 'MFWAM (dalga/swell), Mercator (SST) – Météo-France', points: P.sea.length },
    complete: [...done.values()].every((d) => d.status === 'yeni'),
    ...(stop ? { stop_reason: stop.message } : {}),
    calls: { planned: plan(), used: ctx.throttle.used, budget: cfg.day, api: cfg.key ? 'customer' : 'free' },
    duration_s: Math.round((ctx.now() - started) / 1000),
    models: manifestModels,
  };
  files['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 1) + '\n');
  writeAtomic(opts.out, files);
  fs.writeFileSync(path.join(opts.out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>rotahava-veri</title>` +
    `<p>RotaHava harita ızgaraları: <a href="latest/manifest.json">latest/manifest.json</a></p><p>Veri: ${ATTRIBUTION}</p>\n`);
  log(`BİTTİ: ${wanted.map((m) => `${m.id}=${done.get(m.id).status}`).join(', ')} → ${path.join(opts.out, 'latest')}; ` +
    `çağrı ${ctx.throttle.used}; süre ${manifest.duration_s} sn`);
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
