// node --test test/karne.test.mjs — rüzgâr karnesi (ağsız)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hourlyObs, seaRows, add, done, score, best, collect, compute, MODELS } from '../scripts/karne.mjs';

const st = [{ id: 'AAAA', ad: 'A', lat: 37, lon: 27, bolge: 'Ege' }];
const T0 = Date.UTC(2026, 11, 26, 7);

test('METAR saat başına oturur: en yakın kayıt, 20 dk sınırı, değişken yön ve sakin hava', () => {
  const m = (min, wspd, wdir) => ({ icaoId: 'AAAA', obsTime: T0 / 1000 + min * 60, wspd, wdir });
  const o = hourlyObs([m(-10, 12, 300), m(5, 14, 310), m(30, 99, 0), m(50, 5, 'VRB'), m(115, 0, 0), { icaoId: 'AAAA', obsTime: T0 / 1000 }]).AAAA;
  assert.deepEqual(o, { '2026-12-26T07': [310, 14, null], '2026-12-26T08': [null, 5, null], '2026-12-26T09': [0, 0, null] });
});

test('deniz istasyonu: m/s knot olur, kalite işareti 1 olmayan ve boş kayıt atılır; Hepsi ortalamasına karışmaz', () => {
  const csv = '2026-12-26T07:00:00Z,5.0,1,325.0,1\n2026-12-26T07:05:00Z,NaN,9,NaN,9\n2026-12-26T08:00:00Z,30.0,4,10,1\n2026-12-26T09:00:00Z,10.0,1,NaN,9\n';
  assert.deepEqual(hourlyObs(seaRows(csv, 'D')).D, { '2026-12-26T07': [325, 9.7, null], '2026-12-26T09': [null, 19.4, null] });
  const k = score([fc([1, 2, 3, 4])], obs, [{ ...st[0], veri: 'x' }]);
  assert.equal(k.sonuc.hepsi, undefined);
  assert.ok(k.sonuc.bolge.Ege.gun1);
});

test('hata, sapma, yönlü hata ve kaçan kuvvetli rüzgâr', () => {
  const a = { n: 0, abs: 0, bias: 0, sq: 0, vn: 0, vsq: 0, gn: 0, gabs: 0, strong: 0, missed: 0 };
  add(a, [10, 0, 20], [90, 10, 25]); // hız aynı, yön 90° farklı
  add(a, [10, 0, null], [null, 20, null]);
  const d = done(a);
  assert.equal(d.ortalama_hata, 5);
  assert.equal(d.sapma, -5);
  assert.equal(d.vektor_rmse, 14.14);
  assert.equal(d.ani_hata, 5);
  assert.deepEqual([d.kuvvetli_n, d.kuvvetli_kacan], [1, 1]);
});

const fc = (hatalar) => ({
  verildi: new Date(T0 + 600e3).toISOString(), baslangic: new Date(T0).toISOString(), saatler: 72,
  modeller: Object.fromEntries(Object.keys(MODELS).map((m, i) => [m, { AAAA: [Array(72).fill(10 + hatalar[i]), Array(72).fill(0), Array(72).fill(15)] }])),
});
const obs = { AAAA: Object.fromEntries(Array.from({ length: 72 }, (_, i) => [new Date(T0 + i * 3600e3).toISOString().slice(0, 13), [0, 10, null]])) };

test('gün ayrımı: verildiği andan sonrası; bir model eksikse o saat hiçbirine yazılmaz', () => {
  const f = fc([1, 2, 3, 4]);
  f.modeller.gfs.AAAA[0][5] = null;
  const k = score([f], obs, st), g = k.sonuc.hepsi.Hepsi;
  assert.equal(g.gun1.ecmwf.n, 23); // 0. saat geçmişte, 5. saat eksik, 24 saat 10 dk öncesine kadar
  assert.deepEqual([g.gun1.ecmwf.ortalama_hata, g.gun1.gfs.ortalama_hata], [1, 4]);
  assert.equal(g.gun1.ecmwf.n + g.gun2.ecmwf.n + g.gun3.ecmwf.n, 70);
  assert.ok(k.sonuc.bolge.Ege && k.sonuc.istasyon.AAAA);
});

test('en iyi model yalnız yeterli örnek ve belirgin farkla', () => {
  const r = (n, a, b) => ({ x: { n, ortalama_hata: a }, y: { n, ortalama_hata: b } });
  assert.equal(best(r(500, 2, 3)), 'x');
  assert.equal(best(r(50, 2, 3)), null);
  assert.equal(best(r(500, 2, 2.05)), null);
});

test('deniz istasyonu alınamazsa havalimanı ölçümü yine yazılır', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karne-')), hourly = {};
  for (const [api] of Object.values(MODELS)) for (const v of ['wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m']) hourly[`${v}_${api}`] = Array(72).fill(10);
  await collect(dir, [...st, { ...st[0], id: 'D', veri: 'x' }], { now: T0, fetchFn: async (u) => {
    if (u.includes('emodnet')) return new Response('x', { status: 500 });
    if (u.includes('metar')) { assert.ok(!u.includes(',D')); return Response.json([{ icaoId: 'AAAA', obsTime: T0 / 1000, wspd: 9, wdir: 20 }]); }
    return Response.json([{ hourly }, { hourly }]);
  } });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'olcum', '2026-12-26.json'), 'utf8'))), ['AAAA']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('havalimanları dörder dörder istenir (servisin 400 kayıt sınırı)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karne-')), many = Array.from({ length: 9 }, (_, i) => ({ ...st[0], id: `A${i}` })), ids = [];
  await assert.rejects(collect(dir, many, { now: T0, fetchFn: async (u) => {
    if (!u.includes('metar')) return Response.json([]);
    ids.push(new URL(u).searchParams.get('ids').split(',').length);
    return Response.json([]);
  } }), /0\/9 nokta|1\/9 nokta/);
  assert.deepEqual(ids, [4, 4, 1]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('toplama: dosyalar yazılır, bugünkü tahmin değişmez, anahtar hiçbir yere sızmaz', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karne-')), urls = [];
  const fetchFn = async (u) => {
    urls.push(u);
    if (u.includes('metar')) return Response.json([{ icaoId: 'AAAA', obsTime: T0 / 1000 + 7200, wspd: 9, wdir: 20 }]);
    const hourly = {};
    for (const [api] of Object.values(MODELS)) for (const v of ['wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m']) hourly[`${v}_${api}`] = Array(72).fill(12.34);
    return Response.json({ hourly });
  };
  await collect(dir, st, { now: T0, key: 'GIZLI', fetchFn });
  assert.match(urls[1], /customer-api.*cell_selection=land/);
  const p = path.join(dir, 'tahmin', '2026-12-26.json'), once = fs.readFileSync(p, 'utf8');
  await collect(dir, st, { now: T0 + 3600e3, key: 'GIZLI', fetchFn });
  assert.equal(urls.length, 3);
  assert.equal(fs.readFileSync(p, 'utf8'), once);
  const k = compute(dir, st, T0 + 86400e3);
  assert.equal(k.sonuc.hepsi.Hepsi.gun1.ecmwf.n, 1);
  assert.equal(k.sonuc.hepsi.Hepsi.gun1.ecmwf.ortalama_hata, 3.3);
  assert.match(fs.readFileSync(path.join(dir, 'KARNE.md'), 'utf8'), /3,3/);
  for (const f of fs.readdirSync(dir, { recursive: true })) { const q = path.join(dir, String(f)); if (fs.statSync(q).isFile()) assert.ok(!fs.readFileSync(q, 'utf8').includes('GIZLI')); }
  await assert.rejects(collect(dir, st, { now: T0 + 2 * 86400e3, key: 'GIZLI', fetchFn: async (u) => u.includes('metar') ? Response.json([]) : new Response('x', { status: 400 }) }), (e) => !e.message.includes('GIZLI') && /HTTP 400/.test(e.message));
  fs.rmSync(dir, { recursive: true, force: true });
});
