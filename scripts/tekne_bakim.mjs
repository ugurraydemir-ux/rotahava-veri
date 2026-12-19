// Tekne bakım ve çekek yerleri (OpenStreetMap, ODbL) → static/latest/tekne_bakim.json
// Yayın adresi: https://ugurraydemir-ux.github.io/rotahava-veri/latest/tekne_bakim.json
//
// Kullanım (depo kökünden):
//   node scripts/tekne_bakim.mjs [çıktı_dosyası] [önbellek_klasörü]
//   Varsayılan çıktı static/latest/tekne_bakim.json. Önbellekte olan parçalar yeniden indirilmez.
//
// Bölge: deniz işaretleriyle aynı 2°×2° parçalar (scripts/seamark/parcalar.json).
// Kıyı süzgeci: parçalar iç bölgeleri de kapsadığı için yalnızca bir deniz işaretine
// (static/seamark/isaretler.json.gz) KIYI_KM içinde olan yerler tutulur.
// Yalnızca OSM'de olan bilgi yazılır; ad/telefon/web uydurulmaz. Telefon yalnızca adı olan ve
// craft/shop/boatyard etiketli işletmelerde tutulur (kişisel numara riski).
// Parçalardan biri bile inmezse hiçbir şey yazılmaz (çıkış kodu 2).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const TURLER = ['cekek', 'bakim', 'vinc', 'kizak', 'tekne_parki', 'tekne_yapim', 'malzeme', 'tersane'];
export const KAYNAK = '© OpenStreetMap katkıda bulunanlar (ODbL)';
export const BIRLESTIRME_M = 100;
export const KIYI_KM = 20;

const ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

export function sorgu(s, w, n, e) {
  const b = `(${s},${w},${n},${e})`;
  return '[out:json][timeout:150];(' +
    `nwr["waterway"="boatyard"]${b};` +
    `nwr["industrial"="shipyard"]${b};` +
    `nwr["craft"="boatbuilder"]${b};` +
    `nwr["shop"="boat"]${b};` +
    `nwr["amenity"="boat_storage"]${b};` +
    `nwr["leisure"="slipway"]${b};` +
    `nwr["seamark:type"="small_craft_facility"]["seamark:small_craft_facility:category"~"boat_hoist|slipway|boatyard|chandler"]${b};` +
    `nwr["service:boat:repair"="yes"]${b};` +
    `nwr["repair"="boat"]${b};` +
    ');out tags center;';
}

/** OSM etiketlerinden tür listesi (boşsa bu öğe alınmaz). */
export function turlerBul(t) {
  const s = new Set();
  if (t.waterway === 'boatyard') s.add('bakim').add('cekek');
  if (t.industrial === 'shipyard') s.add('tersane');
  if (t.craft === 'boatbuilder') s.add('tekne_yapim');
  if (t.shop === 'boat') s.add('malzeme');
  if (t.amenity === 'boat_storage') s.add('tekne_parki');
  if (t.leisure === 'slipway') s.add('kizak');
  if (t['seamark:type'] === 'small_craft_facility') {
    const k = String(t['seamark:small_craft_facility:category'] || '').split(';').map((x) => x.trim());
    if (k.includes('boat_hoist')) s.add('vinc');
    if (k.includes('slipway')) s.add('kizak');
    if (k.includes('boatyard')) s.add('bakim').add('cekek');
    if (k.includes('chandler')) s.add('malzeme');
  }
  if (t['service:boat:repair'] === 'yes' || t.repair === 'boat') s.add('bakim');
  return TURLER.filter((x) => s.has(x));
}

const r5 = (v) => Math.round(v * 1e5) / 1e5;
const temizMetin = (v, max) => {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s && s.length <= max ? s : null;
};
const isletmeMi = (t) => t.waterway === 'boatyard' || t.craft !== undefined || t.shop !== undefined;

/** Tek bir Overpass öğesini çıktı öğesine çevirir (alınmayacaksa null). */
export function ogeYap(e) {
  const t = e.tags || {};
  const turler = turlerBul(t);
  if (!turler.length) return null;
  // Erişimi kapalı kızak / park: denizciye yararı yok.
  if ((t.access === 'private' || t.access === 'no') && turler.every((x) => x === 'kizak' || x === 'tekne_parki')) return null;
  const lat = e.type === 'node' ? e.lat : e.center?.lat;
  const lon = e.type === 'node' ? e.lon : e.center?.lon;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const ad = temizMetin(t.name ?? t['seamark:name'], 120);
  let tel = null;
  if (ad && isletmeMi(t)) {
    tel = temizMetin(t.phone ?? t['contact:phone'], 60);
    if (tel && !/^[+0-9 ()./;-]{6,}$/.test(tel)) tel = null;
  }
  let web = ad ? temizMetin(t.website ?? t['contact:website'] ?? t.url, 200) : null;
  if (web && !/^https?:\/\/[^\s"<>]+$/i.test(web)) web = null;
  const tip = { node: ['n', 'node'], way: ['w', 'way'], relation: ['r', 'relation'] }[e.type];
  if (!tip) return null;
  return {
    id: `osm:${tip[0]}${e.id}`, ad, lat: r5(lat), lon: r5(lon), turler, tel, web,
    osm_url: `https://www.openstreetmap.org/${tip[1]}/${e.id}`,
  };
}

export function mesafeM(a, b) {
  const R = Math.PI / 180;
  const x = Math.sin(((b.lat - a.lat) * R) / 2) ** 2 +
    Math.cos(a.lat * R) * Math.cos(b.lat * R) * Math.sin(((b.lon - a.lon) * R) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
}

/**
 * 100 m içindeki kopyaları birleştirir: türler birleşir, ad korunur. Farklı adlı iki yer
 * birleştirilmez. Bilgisi zengin olan (adlı, telefonlu…) öğenin kimliği kalır.
 */
export function birlestir(ogeler) {
  const puan = (o) => (o.ad ? 4 : 0) + (o.tel ? 2 : 0) + (o.web ? 1 : 0) + o.turler.length / 10;
  const sirali = [...new Map(ogeler.map((o) => [o.id, o])).values()]
    .sort((a, b) => puan(b) - puan(a) || a.id.localeCompare(b.id));
  const hucre = 0.002; // ~200 m
  const izgara = new Map();
  const anahtar = (i, j) => `${i}:${j}`;
  const sonuc = [];
  for (const o of sirali) {
    const i = Math.floor(o.lat / hucre), j = Math.floor(o.lon / hucre);
    let hedef = null;
    for (let di = -1; di <= 1 && !hedef; di++)
      for (let dj = -1; dj <= 1 && !hedef; dj++)
        for (const a of izgara.get(anahtar(i + di, j + dj)) || []) {
          const adUyumlu = !a.ad || !o.ad || a.ad.toLocaleLowerCase('tr') === o.ad.toLocaleLowerCase('tr');
          if (adUyumlu && mesafeM(a, o) <= BIRLESTIRME_M) { hedef = a; break; }
        }
    if (hedef) {
      hedef.turler = TURLER.filter((x) => hedef.turler.includes(x) || o.turler.includes(x));
      hedef.ad ??= o.ad;
      if (!hedef.tel && o.tel && hedef.ad === o.ad) hedef.tel = o.tel;
      if (!hedef.web && o.web && hedef.ad === o.ad) hedef.web = o.web;
      continue;
    }
    const k = anahtar(i, j);
    if (!izgara.has(k)) izgara.set(k, []);
    const kopya = { ...o, turler: [...o.turler] };
    izgara.get(k).push(kopya);
    sonuc.push(kopya);
  }
  return sonuc.sort((a, b) => a.lat - b.lat || a.lon - b.lon || a.id.localeCompare(b.id));
}

/** Kıyı süzgeci: deniz işareti noktalarına KIYI_KM içinde olanlar. */
export function kiyiSuzgeci(isaretler, km = KIYI_KM) {
  const h = 0.25;
  const set = new Set(isaretler.map(([la, lo]) => `${Math.floor(la / h)}:${Math.floor(lo / h)}`));
  const izgara = new Map();
  for (const [la, lo] of isaretler) {
    const k = `${Math.floor(la / h)}:${Math.floor(lo / h)}`;
    if (!izgara.has(k)) izgara.set(k, []);
    izgara.get(k).push({ lat: la, lon: lo });
  }
  return (o) => {
    const i = Math.floor(o.lat / h), j = Math.floor(o.lon / h);
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++) {
        if (!set.has(`${i + di}:${j + dj}`)) continue;
        for (const p of izgara.get(`${i + di}:${j + dj}`)) if (mesafeM(o, p) <= km * 1000) return true;
      }
    return false;
  };
}

/** Şema ve güvenlik denetimi. Dönüş: hata listesi (boşsa geçerli). */
export function dogrula(j, onceki = null, { minOran = 0.4 } = {}) {
  const h = [];
  if (!j || typeof j !== 'object') return ['JSON nesnesi değil'];
  const ust = ['surum', 'uretim_zamani', 'kaynak', 'ogeler'];
  if (JSON.stringify(Object.keys(j)) !== JSON.stringify(ust)) h.push(`üst alanlar ${Object.keys(j)} ≠ ${ust}`);
  if (j.surum !== 1) h.push('surum 1 olmalı');
  if (typeof j.uretim_zamani !== 'string' || Number.isNaN(Date.parse(j.uretim_zamani))) h.push('uretim_zamani geçersiz');
  if (j.kaynak !== KAYNAK) h.push('kaynak/atıf metni değişmiş');
  if (!Array.isArray(j.ogeler) || j.ogeler.length === 0) return [...h, 'öğe listesi boş'];
  const alanlar = ['id', 'ad', 'lat', 'lon', 'turler', 'tel', 'web', 'osm_url'];
  const idler = new Set();
  for (const [n, o] of j.ogeler.entries()) {
    const yer = `öğe ${n} (${o?.id})`;
    if (JSON.stringify(Object.keys(o || {})) !== JSON.stringify(alanlar)) { h.push(`${yer}: alanlar`); continue; }
    const m = /^osm:([nwr])(\d+)$/.exec(o.id);
    if (!m) h.push(`${yer}: id`);
    else if (o.osm_url !== `https://www.openstreetmap.org/${{ n: 'node', w: 'way', r: 'relation' }[m[1]]}/${m[2]}`) h.push(`${yer}: osm_url`);
    if (idler.has(o.id)) h.push(`${yer}: tekrar eden id`);
    idler.add(o.id);
    if (!(o.ad === null || (typeof o.ad === 'string' && o.ad.length > 0 && o.ad.length <= 120))) h.push(`${yer}: ad`);
    if (!Number.isFinite(o.lat) || o.lat < 29 || o.lat > 49 || r5(o.lat) !== o.lat) h.push(`${yer}: lat`);
    if (!Number.isFinite(o.lon) || o.lon < -7 || o.lon > 43 || r5(o.lon) !== o.lon) h.push(`${yer}: lon`);
    if (!Array.isArray(o.turler) || !o.turler.length || o.turler.some((x) => !TURLER.includes(x)) ||
        new Set(o.turler).size !== o.turler.length) h.push(`${yer}: turler`);
    if (o.tel !== null && (typeof o.tel !== 'string' || !o.ad)) h.push(`${yer}: tel (adsız yerde telefon olamaz)`);
    if (o.web !== null && (typeof o.web !== 'string' || !/^https?:\/\//i.test(o.web))) h.push(`${yer}: web`);
    if (h.length > 50) break;
  }
  if (onceki?.ogeler?.length && j.ogeler.length < onceki.ogeler.length * minOran)
    h.push(`öğe sayısı %${Math.round((1 - j.ogeler.length / onceki.ogeler.length) * 100)} düştü (${onceki.ogeler.length} → ${j.ogeler.length})`);
  return h;
}

export async function indir(q) {
  for (let deneme = 0; deneme < 8; deneme++) {
    const ep = ENDPOINTS[deneme % ENDPOINTS.length];
    try {
      const y = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8', 'User-Agent': 'rotahava-data-tool' },
        body: 'data=' + encodeURIComponent(q),
        signal: AbortSignal.timeout(200_000),
      });
      const metin = await y.text();
      if (y.status !== 200 || !metin.trimStart().startsWith('{')) throw new Error(`HTTP ${y.status}`);
      const j = JSON.parse(metin);
      if (j.remark && /error|timed out|runtime/i.test(j.remark)) throw new Error(j.remark);
      return j;
    } catch (e) {
      console.error(`  deneme ${deneme + 1} (${ep}): ${e.message}`);
      await new Promise((r) => setTimeout(r, (4 + deneme * 4) * 1000));
    }
  }
  return null;
}

async function main() {
  const kok = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const [cikti = path.join(kok, 'static/latest/tekne_bakim.json'), onbellek = path.join(kok, '.tmp-tekne-onbellek')] =
    process.argv.slice(2);
  fs.mkdirSync(onbellek, { recursive: true });
  const parcalar = JSON.parse(fs.readFileSync(path.join(kok, 'scripts/seamark/parcalar.json'), 'utf8'));
  console.log(`Parça: ${parcalar.length}`);
  const ham = [];
  const inmeyen = [];
  for (const [i, [la, lo]] of parcalar.entries()) {
    const f = path.join(onbellek, `tb_${la}_${lo}.json`);
    let j = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
    if (!j) {
      j = await indir(sorgu(la, lo, la + 2, lo + 2));
      if (!j) { inmeyen.push(`${la},${lo}`); continue; }
      fs.writeFileSync(f, JSON.stringify(j));
      await new Promise((r) => setTimeout(r, 1500));
    }
    ham.push(...(j.elements || []));
    if ((i + 1) % 10 === 0) console.log(`  ${i + 1}/${parcalar.length}, ham öğe ${ham.length}`);
  }
  if (inmeyen.length) {
    console.error(`İNDİRİLEMEYEN PARÇA: ${inmeyen.join(' ')}`);
    process.exit(2);
  }
  const isaretler = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(kok, 'static/seamark/isaretler.json.gz'))))
    .noktalar.map((p) => [p[1], p[2]]);
  const kiyida = kiyiSuzgeci(isaretler);
  const adaylar = ham.map(ogeYap).filter(Boolean);
  const kiyidakiler = adaylar.filter(kiyida);
  const ogeler = birlestir(kiyidakiler);
  const sonuc = { surum: 1, uretim_zamani: new Date().toISOString(), kaynak: KAYNAK, ogeler };
  const onceki = fs.existsSync(cikti) ? JSON.parse(fs.readFileSync(cikti, 'utf8')) : null;
  const hatalar = dogrula(sonuc, onceki);
  console.log(`Ham ${ham.length} → uygun ${adaylar.length} → kıyıda ${kiyidakiler.length} → birleşik ${ogeler.length}`);
  const sayac = Object.fromEntries(TURLER.map((t) => [t, ogeler.filter((o) => o.turler.includes(t)).length]));
  console.log('Türlere göre:', JSON.stringify(sayac));
  if (hatalar.length) {
    console.error('DENETİM BAŞARISIZ, yazılmadı:\n- ' + hatalar.slice(0, 20).join('\n- '));
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(cikti), { recursive: true });
  fs.writeFileSync(cikti, JSON.stringify(sonuc));
  console.log(`Yazıldı: ${cikti} (${fs.statSync(cikti).size} bayt)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
