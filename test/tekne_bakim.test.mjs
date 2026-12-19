// node --test test/tekne_bakim.test.mjs — ağsız: etiket eşleme, kişisel veri kuralı, birleştirme, şema denetimi.
// static/latest/tekne_bakim.json varsa onu da şemaya göre denetler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { turlerBul, ogeYap, birlestir, kiyiSuzgeci, dogrula, KAYNAK, TURLER } from '../scripts/tekne_bakim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dugum = (id, tags, lat = 36.85, lon = 28.27) => ({ type: 'node', id, lat, lon, tags });
const paket = (ogeler) => ({ surum: 1, uretim_zamani: '2026-12-19T00:00:00.000Z', kaynak: KAYNAK, ogeler });

test('OSM etiketleri türlere eşlenir', () => {
  assert.deepEqual(turlerBul({ waterway: 'boatyard' }), ['cekek', 'bakim']);
  assert.deepEqual(turlerBul({ industrial: 'shipyard' }), ['tersane']);
  assert.deepEqual(turlerBul({ craft: 'boatbuilder' }), ['tekne_yapim']);
  assert.deepEqual(turlerBul({ shop: 'boat' }), ['malzeme']);
  assert.deepEqual(turlerBul({ amenity: 'boat_storage' }), ['tekne_parki']);
  assert.deepEqual(turlerBul({ leisure: 'slipway' }), ['kizak']);
  assert.deepEqual(
    turlerBul({ 'seamark:type': 'small_craft_facility', 'seamark:small_craft_facility:category': 'boat_hoist;chandler' }),
    ['vinc', 'malzeme'],
  );
  assert.deepEqual(turlerBul({ 'service:boat:repair': 'yes' }), ['bakim']);
  assert.deepEqual(turlerBul({ repair: 'boat' }), ['bakim']);
  assert.deepEqual(turlerBul({ amenity: 'cafe' }), []);
});

test('öğe biçimi: alan, km yuvarlama, alan merkezi, osm adresi', () => {
  const o = ogeYap(dugum(5, { waterway: 'boatyard', name: 'Örnek Çekek', phone: '+90 252 000 00 00', website: 'https://ornek.example' }, 36.123456789, 28.987654321));
  assert.deepEqual(o, {
    id: 'osm:n5', ad: 'Örnek Çekek', lat: 36.12346, lon: 28.98765, turler: ['cekek', 'bakim'],
    tel: '+90 252 000 00 00', web: 'https://ornek.example', osm_url: 'https://www.openstreetmap.org/node/5',
  });
  const w = ogeYap({ type: 'way', id: 9, center: { lat: 36.5, lon: 28.5 }, tags: { leisure: 'slipway' } });
  assert.equal(w.id, 'osm:w9');
  assert.equal(w.osm_url, 'https://www.openstreetmap.org/way/9');
  assert.equal(ogeYap({ type: 'way', id: 1, tags: { leisure: 'slipway' } }), null, 'merkezi olmayan alan');
  assert.equal(ogeYap(dugum(6, { leisure: 'slipway', access: 'private' })), null, 'özel kızak alınmaz');
});

test('kişisel veri: telefon yalnızca adlı işletmede; ad/telefon uydurulmaz', () => {
  // Adsız → telefon ve web atılır
  const a = ogeYap(dugum(1, { craft: 'boatbuilder', phone: '+90 532 000 00 00', website: 'https://x.example' }));
  assert.equal(a.ad, null);
  assert.equal(a.tel, null);
  assert.equal(a.web, null);
  // Adlı ama işletme etiketi yok (kızak) → telefon atılır
  const b = ogeYap(dugum(2, { leisure: 'slipway', name: 'Köy kızağı', phone: '+90 532 000 00 00' }));
  assert.equal(b.ad, 'Köy kızağı');
  assert.equal(b.tel, null);
  // Adlı işletme → telefon kalır; contact:phone da okunur
  assert.equal(ogeYap(dugum(3, { shop: 'boat', name: 'Marin', 'contact:phone': '+90 252 111 11 11' })).tel, '+90 252 111 11 11');
  // Bozuk web / telefon alınmaz
  const c = ogeYap(dugum(4, { shop: 'boat', name: 'Marin', phone: 'ara beni', website: 'javascript:alert(1)' }));
  assert.equal(c.tel, null);
  assert.equal(c.web, null);
});

test('100 m içindeki kopyalar birleşir; farklı adlı yerler ayrı kalır', () => {
  const alan = ogeYap({ type: 'way', id: 10, center: { lat: 36.85, lon: 28.27 }, tags: { waterway: 'boatyard', name: 'Yat Çekek' } });
  const nokta = ogeYap(dugum(11, { leisure: 'slipway' }, 36.8503, 28.2702)); // ~40 m
  const vinc = ogeYap(dugum(12, { 'seamark:type': 'small_craft_facility', 'seamark:small_craft_facility:category': 'boat_hoist' }, 36.8506, 28.2703));
  const baska = ogeYap(dugum(13, { shop: 'boat', name: 'Başka Marin' }, 36.8502, 28.2701));
  const uzak = ogeYap(dugum(14, { leisure: 'slipway' }, 36.86, 28.27)); // ~1,1 km
  const s = birlestir([nokta, vinc, alan, baska, uzak]);
  assert.equal(s.length, 3);
  const yat = s.find((o) => o.ad === 'Yat Çekek');
  assert.equal(yat.id, 'osm:w10');
  assert.deepEqual(yat.turler, ['cekek', 'bakim', 'vinc', 'kizak']);
  assert.ok(s.some((o) => o.ad === 'Başka Marin'));
  assert.deepEqual(birlestir([alan, alan]).length, 1, 'aynı kimlik bir kez');
});

test('kıyı süzgeci: deniz işaretine 20 km içinde olanlar', () => {
  const kiyida = kiyiSuzgeci([[36.85, 28.27]]);
  assert.equal(kiyida({ lat: 36.9, lon: 28.3 }), true);
  assert.equal(kiyida({ lat: 39.9, lon: 32.8 }), false);
});

test('şema denetimi: boş liste, %60+ düşüş, alan ve tel kuralları', () => {
  const o = ogeYap(dugum(1, { waterway: 'boatyard', name: 'A' }));
  assert.deepEqual(dogrula(paket([o])), []);
  assert.ok(dogrula(paket([])).some((h) => /boş/.test(h)));
  const onceki = paket(Array.from({ length: 10 }, (_, i) => ({ ...o, id: `osm:n${i}` })));
  assert.ok(dogrula(paket([o, { ...o, id: 'osm:n99', osm_url: 'https://www.openstreetmap.org/node/99' }, { ...o, id: 'osm:n98', osm_url: 'https://www.openstreetmap.org/node/98' }]), onceki).some((h) => /düştü/.test(h)));
  assert.deepEqual(dogrula(paket([o, ...Array.from({ length: 3 }, (_, i) => ({ ...o, id: `osm:n${i + 50}`, osm_url: `https://www.openstreetmap.org/node/${i + 50}` }))]), onceki), []);
  assert.ok(dogrula(paket([{ ...o, ad: null, tel: '+90 1' }])).some((h) => /tel/.test(h)));
  assert.ok(dogrula(paket([{ ...o, turler: ['baska'] }])).some((h) => /turler/.test(h)));
  assert.ok(dogrula(paket([{ ...o, lat: 36.123456 }])).some((h) => /lat/.test(h)));
  assert.ok(dogrula(paket([{ ...o, ekstra: 1 }])).some((h) => /alanlar/.test(h)));
  assert.ok(dogrula(paket([o, o])).some((h) => /tekrar/.test(h)));
  assert.ok(dogrula({ ...paket([o]), kaynak: 'x' }).some((h) => /kaynak/.test(h)));
  assert.equal(TURLER.length, 8);
});

test('depodaki tekne_bakim.json (varsa) şemaya uygun', { skip: !fs.existsSync(path.join(ROOT, 'static/latest/tekne_bakim.json')) }, () => {
  const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'static/latest/tekne_bakim.json'), 'utf8'));
  assert.deepEqual(dogrula(j), []);
});
