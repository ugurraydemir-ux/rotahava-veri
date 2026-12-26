#!/usr/bin/env node
// Rüzgâr karnesi: kıyı havalimanlarının ölçümü (METAR) ile modellerin ÖNCEDEN verdiği tahmin karşılaştırılır.
//   node scripts/karne.mjs --dir <klasör>            tahmini ve ölçümü topla, karneyi hesapla
//   node scripts/karne.mjs --dir <klasör> --hesapla  yalnız hesap (ağ yok)
// Klasör: tahmin/<gün>.json (o gün verilen 72 saatlik tahmin), olcum/<gün>.json, karne.json, KARNE.md
// Ölçüm: NOAA/NWS Aviation Weather Center (kamu malı); `veri` alanı olan deniz istasyonları: HCMR / EMODnet Physics (CC BY-SA).
// Deniz istasyonları kendi bölgesinde sayılır, havalimanı genel ortalamasına (Hepsi) karışmaz. Tahmin: Open-Meteo (CC BY 4.0).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MODELS = { ecmwf: ['ecmwf_ifs', 'ECMWF 9 km'], icon: ['icon_eu', 'ICON-EU 7 km'], icon13: ['icon_global', 'ICON 13 km'], gfs: ['gfs_global', 'GFS'] };
export const HOURS = 72, KEEP_DAYS = 90, MIN_N = 200;
const H = 3600e3, day = (t) => new Date(t).toISOString().slice(0, 10);

/** METAR listesi → { istasyon: { saat(ISO, saat başı): [yön|null, hız, ani|null] } }; saat başına en yakın, en çok 20 dk. */
export function hourlyObs(metars) {
  const out = {}, best = {};
  for (const m of metars) {
    if (typeof m.wspd !== 'number' || m.wspd < 0 || m.wspd > 120 || !m.obsTime) continue;
    const t = m.obsTime * 1000, h = Math.round(t / H) * H, d = Math.abs(t - h), k = m.icaoId + h;
    if (d > 20 * 60e3 || (best[k] ?? Infinity) <= d) continue;
    best[k] = d;
    const dir = m.wspd === 0 ? 0 : typeof m.wdir === 'number' ? m.wdir : null;
    (out[m.icaoId] ??= {})[new Date(h).toISOString().slice(0, 13)] = [dir, m.wspd, typeof m.wgst === 'number' ? m.wgst : null];
  }
  return out;
}

/** EMODnet ERDDAP csv0 (time,WSPD m/s,QC,WDIR,QC) → hourlyObs girdisi; yalnız kalite işareti 1 olanlar. */
export function seaRows(csv, id) {
  const num = (x) => (x === '' || x === undefined ? NaN : Number(x));
  return csv.trim().split('\n').map((l) => l.split(',')).filter((c) => c[2] === '1' && Number.isFinite(num(c[1]))).map((c) => ({
    icaoId: id, obsTime: Date.parse(c[0]) / 1000, wspd: Math.round(c[1] * 19.43844) / 10, wdir: c[4]?.trim() === '1' && Number.isFinite(num(c[3])) ? num(c[3]) : null,
  }));
}

const acc = () => ({ n: 0, abs: 0, bias: 0, sq: 0, vn: 0, vsq: 0, gn: 0, gabs: 0, strong: 0, missed: 0 });
export function add(a, [fw, fd, fg], [od, ow, og]) {
  const e = fw - ow;
  a.n++; a.abs += Math.abs(e); a.bias += e; a.sq += e * e;
  if (od != null && fd != null) {
    const r = Math.PI / 180, du = fw * Math.sin(fd * r) - ow * Math.sin(od * r), dv = fw * Math.cos(fd * r) - ow * Math.cos(od * r);
    a.vn++; a.vsq += du * du + dv * dv;
  }
  if (og != null && fg != null) { a.gn++; a.gabs += Math.abs(fg - og); }
  // Tehlikeli yanılma: ölçüm 17 kn ve üstü (6 kuvvet sınırına yakın), tahmin 5 kn'dan fazla düşük.
  if (ow >= 17) { a.strong++; if (e < -5) a.missed++; }
}
const r2 = (x) => Math.round(x * 100) / 100;
export const done = (a) => a.n === 0 ? null : {
  n: a.n, ortalama_hata: r2(a.abs / a.n), sapma: r2(a.bias / a.n), rmse: r2(Math.sqrt(a.sq / a.n)),
  vektor_rmse: a.vn ? r2(Math.sqrt(a.vsq / a.vn)) : null, ani_hata: a.gn ? r2(a.gabs / a.gn) : null, ani_n: a.gn,
  kuvvetli_n: a.strong, kuvvetli_kacan: a.missed,
};

/** tahminler: [{verildi, saatler, modeller:{id:{ist:[[hız],[yön],[ani]]}}}], olcum: hourlyObs biçimi. */
export function score(tahminler, olcum, stations) {
  const reg = Object.fromEntries(stations.map((s) => [s.id, s.bolge]));
  const A = {}, get = (...k) => k.reduce((o, x, i) => (o[x] ??= i === k.length - 1 ? acc() : {}), A);
  let ilk = null, son = null;
  for (const t of tahminler) for (let i = 0; i < t.saatler; i++) {
    const at = Date.parse(t.baslangic) + i * H, lead = (at - Date.parse(t.verildi)) / H;
    if (lead <= 0) continue; // tahmin verildiğinde geçmişte kalan saat sayılmaz
    const gun = `gun${Math.min(3, Math.floor(lead / 24) + 1)}`, key = new Date(at).toISOString().slice(0, 13);
    for (const s of stations) {
      const o = olcum[s.id]?.[key];
      if (!o) continue;
      const vals = Object.keys(MODELS).map((m) => t.modeller[m]?.[s.id]?.map((a) => a[i]));
      if (vals.some((v) => !v || v[0] == null)) continue; // bütün modeller aynı saatlerde yarışır
      if (!ilk || key < ilk) ilk = key;
      if (!son || key > son) son = key;
      Object.keys(MODELS).forEach((m, q) => {
        for (const [grup, ad] of [...(s.veri ? [] : [['hepsi', 'Hepsi']]), ['bolge', reg[s.id]], ['istasyon', s.id]]) add(get(grup, ad, gun, m), vals[q], o);
      });
    }
  }
  const sonuc = {};
  for (const [g, x] of Object.entries(A)) for (const [ad, y] of Object.entries(x)) for (const [gun, z] of Object.entries(y)) {
    const row = Object.fromEntries(Object.entries(z).map(([m, a]) => [m, done(a)]));
    ((sonuc[g] ??= {})[ad] ??= {})[gun] = { ...row, en_iyi: best(row) };
  }
  return { ilk, son, sonuc };
}
/** En isabetli model: yeterli örnek varsa ve ikinciden en az 0,1 kn iyiyse; yoksa null (karar için erken / fark yok). */
export function best(row) {
  const s = Object.entries(row).sort((a, b) => a[1].ortalama_hata - b[1].ortalama_hata);
  return s[0][1].n >= MIN_N && s[1][1].ortalama_hata - s[0][1].ortalama_hata >= 0.1 ? s[0][0] : null;
}

const tr = (x, d = 1) => (x == null ? '–' : x.toFixed(d).replace('.', ','));
export function markdown(k, stations) {
  const ids = Object.keys(MODELS), ad = Object.fromEntries(stations.map((s) => [s.id, s.ad]));
  let s = `# Rüzgâr karnesi\n\nKıyı havalimanları ve deniz istasyonlarındaki gerçek ölçüm ile önceden verilmiş tahminin karşılaştırması. Sayılar ortalama hatadır (knot); küçük olan iyidir.\n\n` +
    `Dönem: ${k.ilk ?? '–'} … ${k.son ?? '–'} (UTC), ${k.tahmin_gunu} günlük tahmin, ${stations.filter((x) => !x.veri).length} havalimanı, ${stations.filter((x) => x.veri).length} deniz istasyonu. ` +
    `Kalın: en iyi model; yalnız en az ${MIN_N} ölçüm ve 0,1 knot fark varsa işaretlenir.\n`;
  if (!k.sonuc.hepsi) return s + '\nHenüz karşılaştırılacak saat yok: ilk sonuçlar, tahmin edilen saatler geçtikçe birikir.\n';
  const table = (rows, gun) => {
    s += `\n| | Ölçüm | ${ids.map((i) => MODELS[i][1]).join(' | ')} |\n|---|---|${ids.map(() => '---|').join('')}\n`;
    for (const [n, x] of Object.entries(rows).sort()) if (x[gun]) s += `| ${ad[n] ? `${ad[n]} (${n})` : n} | ${x[gun].ecmwf.n} | ${ids.map((i) => (x[gun].en_iyi === i ? `**${tr(x[gun][i].ortalama_hata)}**` : tr(x[gun][i].ortalama_hata))).join(' | ')} |\n`;
  };
  for (const [gun, t] of [['gun1', '1. gün (24 saat içi)'], ['gun2', '2. gün'], ['gun3', '3. gün']]) {
    if (!k.sonuc.hepsi.Hepsi[gun]) continue;
    s += `\n## ${t}\n`;
    table({ ...k.sonuc.hepsi, ...k.sonuc.bolge }, gun);
  }
  const h = k.sonuc.hepsi.Hepsi.gun1;
  if (h) {
    s += `\n## Ayrıntı (1. gün, bütün havalimanları)\n\n| Model | Sapma | Yönle birlikte hata | Ani rüzgâr hatası | 17+ knot'ta 5 knot'tan fazla düşük |\n|---|---|---|---|---|\n`;
    for (const i of ids) s += `| ${MODELS[i][1]} | ${h[i].sapma > 0 ? '+' : ''}${tr(h[i].sapma)} | ${tr(h[i].vektor_rmse)} | ${tr(h[i].ani_hata)} | ${h[i].kuvvetli_kacan} / ${h[i].kuvvetli_n} |\n`;
    s += `\n## İstasyonlar (1. gün)\n`;
    table(k.sonuc.istasyon, 'gun1');
  }
  return s + `\nHavalimanı ölçümü karadadır; koy içini temsil etmez. METAR hızı tam knot'a yuvarlanır. Deniz istasyonları liman içindeki mareograflardır; açık denizden daha sakin ölçebilir ve "Hepsi" satırına katılmaz.\n\nÖlçüm: NOAA/NWS Aviation Weather Center; HCMR / EMODnet Physics (CC BY-SA). Tahmin: Open-Meteo.com (CC BY 4.0) — ECMWF, DWD, NOAA.\n`;
}

async function get(url, fetchFn, { tries = 3, as = 'json' } = {}) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetchFn(url, { signal: AbortSignal.timeout(40e3) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r[as]();
    } catch (e) {
      // Adreste API anahtarı var: hata iletisine asla adres yazılmaz.
      if (i >= tries) throw new Error(`${new URL(url).hostname}: ${e.name === 'Error' ? e.message : e.name}`);
      await new Promise((r) => setTimeout(r, 5000 * i));
    }
  }
}

export async function collect(dir, stations, { now = Date.now(), key = '', fetchFn = fetch } = {}) {
  const write = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o) + '\n'); };
  // Ölçüm: son 40 saat, gün dosyalarına eklenir. Servis bir istekte en çok 400 kayıt verir: istasyonlar dörder dörder istenir.
  const air = stations.filter((s) => !s.veri).map((s) => s.id), met = [];
  for (let i = 0; i < air.length; i += 4) {
    const part = await get(`https://aviationweather.gov/api/data/metar?ids=${air.slice(i, i + 4).join(',')}&format=json&hours=40`, fetchFn);
    if (part.length >= 400) console.log(`UYARI: ${air.slice(i, i + 4)} kayıt sınırına ulaştı, eski saatler eksik olabilir`);
    met.push(...part);
  }
  // Deniz istasyonları yaklaşık bir gün geç yayınlanır; biri alınamazsa yalnız o atlanır, ertesi gün 4 günlük pencere boşluğu doldurur.
  const sea = (await Promise.all(stations.filter((s) => s.veri).map(async (s) => {
    const from = new Date(now - 96 * H).toISOString().slice(0, 13) + ':00:00Z';
    try {
      return seaRows(await get(`https://platform-erddap.emodnet-physics.eu/erddap/tabledap/${s.veri}.csv0?time,WSPD,WSPD_QC,WDIR,WDIR_QC&time%3E=${from}`, fetchFn, { tries: 2, as: 'text' }), s.id);
    } catch (e) { console.log(`deniz istasyonu ${s.id} alınamadı (${e.message})`); return []; }
  }))).flat();
  const obs = hourlyObs([...met, ...sea]), days = {};
  for (const [id, x] of Object.entries(obs)) for (const [h, v] of Object.entries(x)) ((days[h.slice(0, 10)] ??= {})[id] ??= {})[h] = v;
  for (const [d, x] of Object.entries(days)) {
    const p = path.join(dir, 'olcum', `${d}.json`), old = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {};
    for (const [id, v] of Object.entries(x)) old[id] = { ...v, ...old[id] };
    write(p, old);
  }
  console.log(`ölçüm: ${met.length} METAR, ${sea.length} deniz kaydı, ${Object.keys(obs).length}/${stations.length} istasyon`);
  // Tahmin: günde bir; aynı günün dosyası değiştirilmez.
  const p = path.join(dir, 'tahmin', `${day(now)}.json`);
  if (fs.existsSync(p)) return console.log('tahmin: bugünkü zaten var');
  const t0 = Math.floor(now / H) * H, iso = (t) => new Date(t).toISOString().slice(0, 16), ms = Object.entries(MODELS);
  const q = new URLSearchParams({
    latitude: stations.map((s) => s.lat).join(','), longitude: stations.map((s) => s.lon).join(','), models: ms.map(([, m]) => m[0]).join(','),
    hourly: 'wind_speed_10m,wind_direction_10m,wind_gusts_10m', wind_speed_unit: 'kn', timezone: 'GMT', cell_selection: 'land',
    start_hour: iso(t0), end_hour: iso(t0 + (HOURS - 1) * H), ...(key ? { apikey: key } : {}),
  });
  const res = [].concat(await get(`https://${key ? 'customer-api' : 'api'}.open-meteo.com/v1/forecast?${q}`, fetchFn));
  if (res.length !== stations.length) throw new Error(`tahmin: ${res.length}/${stations.length} nokta`);
  const modeller = {};
  for (const [id, [api]] of ms) modeller[id] = Object.fromEntries(res.map((r, i) => [stations[i].id,
    ['wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m'].map((v) => (r.hourly[`${v}_${api}`] ?? []).map((x) => (x == null ? null : Math.round(x * 10) / 10)))]));
  write(p, { verildi: new Date(now).toISOString(), baslangic: new Date(t0).toISOString(), saatler: HOURS, modeller });
  console.log(`tahmin: ${stations.length} nokta × ${ms.length} model`);
}

export function compute(dir, stations, now = Date.now()) {
  const read = (sub) => {
    const d = path.join(dir, sub);
    return !fs.existsSync(d) ? [] : fs.readdirSync(d).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f) && f.slice(0, 10) >= day(now - KEEP_DAYS * 24 * H)).sort().map((f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')));
  };
  const olcum = {};
  for (const x of read('olcum')) for (const [id, v] of Object.entries(x)) Object.assign((olcum[id] ??= {}), v);
  const tahmin = read('tahmin'), k = { uretildi: new Date(now).toISOString(), pencere_gun: KEEP_DAYS, tahmin_gunu: tahmin.length, ...score(tahmin, olcum, stations) };
  fs.writeFileSync(path.join(dir, 'karne.json'), JSON.stringify(k, null, 1) + '\n');
  fs.writeFileSync(path.join(dir, 'KARNE.md'), markdown(k, stations));
  return k;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv, dir = path.resolve(a[a.indexOf('--dir') + 1] ?? 'karne');
  if (!a.includes('--dir')) { console.error('--dir gerekli'); process.exit(2); }
  const st = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'karne_istasyonlari.json'), 'utf8'));
  fs.mkdirSync(dir, { recursive: true });
  let kod = 0;
  if (!a.includes('--hesapla')) await collect(dir, st, { key: process.env.OPEN_METEO_API_KEY || '' }).catch((e) => { console.error(`HATA: ${e.message}`); kod = 1; });
  const k = compute(dir, st);
  console.log(`karne: ${k.tahmin_gunu} gün, karşılaştırılan ${k.sonuc.hepsi?.Hepsi?.gun1?.ecmwf.n ?? 0} ölçüm (1. gün)`);
  process.exit(kod);
}
