// node --test test/reader.test.mjs
// Ağsız: build.mjs --mock ile sahte veriden (sanal saatle) dist üretir, RHG1'i Dart okuyucusunun aynısıyla
// (scripts/rhg1.mjs → readRhg1, app/lib/map/grid_data.dart GridData.fromBinary ile adım adım aynı) okur.
// Ağ hatası, bütçe ve süre sınırında kısmi yayın ile manifest durum alanları da denenir.
// dist/latest varsa (ör. --points 5 duman testi) onu da okur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRhg1 } from '../scripts/rhg1.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PREV = 'https://ornek.invalid/rotahava-veri/latest/';
const PTS = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'points.json'), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rhv-'));
const clean = { OPEN_METEO_API_KEY: '', KIYI: '', PREV_BASE_URL: '', DAILY_BUDGET: '', HOUR_CAP: '', CHUNK: '', RUN_DEADLINE_MIN: '', MOCK_FAIL_EVERY: '', MOCK_FAIL_MODEL: '', MOCK_PREV_DIR: '' };

function build(args, env = {}) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs'), '--mock', '--start', '2026-12-11T00:00Z', ...args],
    { encoding: 'utf8', env: { ...process.env, ...clean, ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
}
const manifestOf = (out) => JSON.parse(fs.readFileSync(path.join(out, 'latest', 'manifest.json'), 'utf8'));
const verify = (out) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify.mjs'), path.join(out, 'latest'), '--min-bytes', '1000'], { encoding: 'utf8' });

// Önceki yayın: bir kez tam sahte çalıştırma (diğer testler PREV olarak kullanır).
const prevOut = tmp();
const prevRun = build(['--out', prevOut]);

test('sahte tam çalıştırma: sıra, 4 model "yeni", ICON ufku kesilir, azaltılmış nokta listesi, süre < 150 dk', () => {
  assert.equal(prevRun.code, 0, prevRun.out);
  const man = manifestOf(prevOut), dir = path.join(prevOut, 'latest');
  assert.equal(man.format_version, 2);
  assert.equal(man.complete, true);
  assert.equal(man.calls.used, 4 * PTS.counts.points + PTS.counts.sea);
  assert.equal(man.calls.budget, 9800);
  assert.ok(man.duration_s < 150 * 60, `süre ${man.duration_s}`);
  const order = ['marine:', 'ecmwf:', 'icon:', 'icon13:', 'gfs:'].map((s) => prevRun.out.indexOf(s));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'sıra marine → ecmwf → icon → icon13 → gfs');
  assert.ok(order.every((i) => i >= 0));
  assert.ok(!/istek 500\)/.test(prevRun.out) && /istek 250\)/.test(prevRun.out), 'istek başına 250 nokta');
  for (const id of ['ecmwf', 'icon', 'icon13', 'gfs']) {
    const e = man.models[id], b = fs.readFileSync(path.join(dir, e.file));
    assert.equal(e.status, 'yeni');
    assert.equal(crypto.createHash('sha256').update(b).digest('hex'), e.sha256);
    assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(dir, e.gz.file))).equals(b));
    const r = readRhg1(b);
    assert.equal(r.h.v, 1);
    assert.equal(r.h.stepHours, 3);
    assert.equal(r.h.nt, id === 'icon' ? 39 : 80);
    assert.equal(e.horizon_hours, (r.h.nt - 1) * 3);
    assert.equal(r.h.times[1] - r.h.times[0], 3 * 3600);
    assert.equal(r.h.model.id, id);
    assert.equal(r.h.npts, PTS.counts.points);
    assert.equal(r.h.mask, PTS.mask);
    for (let k = 0; k < r.np; k++) assert.equal(Number.isNaN(r.vars.ws[k]), r.pmask[k] === 0); // pmask dışı NaN
    const k0 = r.sea[0];
    assert.ok(Number.isFinite(r.vars.wh[k0]) && Number.isFinite(r.vars.sst[k0]));
  }
  assert.equal(verify(prevOut).status, 0);
});

test('ağ hatası benzetimi: üstel geri çekilmeyle tamamlanır, yeniden denemeler bütçeye sayılır', () => {
  const out = tmp();
  const r = build(['--out', out], { MOCK_FAIL_EVERY: '7', DAILY_BUDGET: '13000', RUN_DEADLINE_MIN: '240' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /ağ hatası \(fetch failed\), 30 sn sonra yeniden \(1\/3\)/);
  const man = manifestOf(out);
  assert.equal(man.complete, true);
  assert.ok(man.calls.used > man.calls.planned, `${man.calls.used} > ${man.calls.planned}`);
  assert.ok(man.calls.used <= 13000);
  fs.rmSync(out, { recursive: true, force: true });
});

test('model ağ hatasıyla düşerse (3 deneme): diğerleri "yeni", o model önceki yayından ya da "yok"', () => {
  const out = tmp();
  const r = build(['--out', out], { MOCK_FAIL_MODEL: 'icon', PREV_BASE_URL: PREV, MOCK_PREV_DIR: path.join(prevOut, 'latest') });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /ağ hatası 3 kez/);
  let man = manifestOf(out);
  assert.equal(man.models.ecmwf.status, 'yeni');
  assert.equal(man.models.gfs.status, 'yeni');
  assert.equal(man.models.icon.status, 'önceki');
  assert.equal(man.models.icon.sha256, manifestOf(prevOut).models.icon.sha256);
  assert.equal(man.complete, false);
  assert.equal(verify(out).status, 0);

  const out2 = tmp();
  assert.equal(build(['--out', out2], { MOCK_FAIL_MODEL: 'icon' }).code, 0);
  man = manifestOf(out2);
  assert.equal(man.models.icon.status, 'yok');
  assert.ok(man.models.icon.reason);
  assert.ok(!fs.existsSync(path.join(out2, 'latest', 'icon.bin')));
  assert.equal(verify(out2).status, 0);
  for (const o of [out, out2]) fs.rmSync(o, { recursive: true, force: true });
});

test('kıyı ızgarası: 0,1°, iki model tek istekte, ağırlık alanı; hata yalnız kıyıyı düşürür', () => {
  const K = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'kiyi_points.json'), 'utf8'));
  const out = tmp(), env = { KIYI: '1', DAILY_BUDGET: '99999', HOUR_CAP: '99999' };
  const r = build(['--out', out], env);
  assert.equal(r.code, 0, r.out);
  const man = manifestOf(out);
  assert.equal(man.calls.used, 4 * PTS.counts.points + PTS.counts.sea + K.counts.points + K.counts.sea);
  assert.ok(!man.models.gfs.kiyi && !man.models.icon13.kiyi);
  for (const id of ['ecmwf', 'icon']) {
    const g = readRhg1(fs.readFileSync(path.join(out, 'latest', man.models[id].kiyi.file)));
    assert.equal(g.h.grid.step, 0.1);
    assert.equal(g.h.nt, Math.min(man.models[id].steps, 40)); // kıyı ayrıntısı ilk 5 gün
    assert.equal(g.h.agirlik.length, g.np);
    const k = K.pmask.indexOf('1');
    assert.ok(Number.isFinite(g.vars.ws[k]));
  }
  assert.equal(verify(out).status, 0);
  // Önceki yayın yeniden kullanılırsa kıyı dosyası da gelir.
  const o2 = tmp();
  assert.equal(build(['--out', o2], { ...env, MOCK_FAIL_MODEL: 'icon', PREV_BASE_URL: PREV, MOCK_PREV_DIR: path.join(out, 'latest') }).code, 0);
  assert.equal(manifestOf(o2).models.icon.status, 'önceki');
  assert.equal(manifestOf(o2).models.icon.kiyi.sha256, man.models.icon.kiyi.sha256);
  assert.ok(manifestOf(o2).models.ecmwf.kiyi);
  assert.equal(verify(o2).status, 0);
  // Bütçe kıyıya yetmezse genel ızgaralar yine yayınlanır.
  const o3 = tmp();
  assert.equal(build(['--out', o3], { KIYI: '1', DAILY_BUDGET: '9800' }).code, 0);
  assert.ok(manifestOf(o3).models.ecmwf.status === 'yeni' && !manifestOf(o3).models.ecmwf.kiyi);
  for (const o of [out, o2, o3]) fs.rmSync(o, { recursive: true, force: true });
});

test('bütçe aşımında kısmi yayın: biten modeller "yeni", başlatılamayan "önceki"', () => {
  const out = tmp();
  const budget = PTS.counts.sea + 3 * PTS.counts.points + 100; // GFS'e yetmez
  const r = build(['--out', out], { DAILY_BUDGET: String(budget), PREV_BASE_URL: PREV, MOCK_PREV_DIR: path.join(prevOut, 'latest'), GFS_ALTERNATE: 'never' });
  assert.equal(r.code, 0, r.out);
  const man = manifestOf(out);
  assert.deepEqual(['ecmwf', 'icon', 'icon13', 'gfs'].map((id) => man.models[id].status), ['yeni', 'yeni', 'yeni', 'önceki']);
  assert.match(man.stop_reason, /bütçe/);
  assert.ok(man.calls.used <= budget);
  assert.equal(man.models.gfs.run_time, manifestOf(prevOut).models.gfs.run_time);
  assert.equal(verify(out).status, 0);
  fs.rmSync(out, { recursive: true, force: true });
});

test('süre sınırında kısmi yayın: saatlik bekleme sınırı aşacaksa durur, bitenler yayınlanır', () => {
  const out = tmp();
  const r = build(['--out', out], { RUN_DEADLINE_MIN: '30' });
  assert.equal(r.code, 0, r.out);
  const man = manifestOf(out);
  assert.equal(man.models.ecmwf.status, 'yeni');
  assert.equal(man.models.gfs.status, 'yok');
  assert.match(man.stop_reason, /süre sınırı/);
  assert.ok(man.duration_s <= 30 * 60);
  fs.rmSync(out, { recursive: true, force: true });
});

test('hiçbir model üretilemezse iş başarısız, dist yazılmaz', () => {
  const out = tmp();
  const r = build(['--out', out], { DAILY_BUDGET: '100' });
  assert.equal(r.code, 4, r.out);
  assert.ok(!fs.existsSync(path.join(out, 'latest')));
  fs.rmSync(out, { recursive: true, force: true });
});

test('küçük fixture ızgarası (uygulama testleri için)', () => {
  const out = tmp();
  assert.equal(build(['--out', out, '--points-file', path.join(ROOT, 'test', 'fixtures', 'tiny_points.json')]).code, 0);
  const r = readRhg1(fs.readFileSync(path.join(out, 'latest', 'ecmwf.bin')));
  assert.equal(r.np, 12);
  assert.equal(r.h.ns, 5);
  assert.equal(r.h.npts, 10);
  fs.rmSync(out, { recursive: true, force: true });
});

test('dist/latest (duman testi çıktısı) varsa okunur', { skip: !fs.existsSync(path.join(ROOT, 'dist', 'latest', 'manifest.json')) }, () => {
  const dir = path.join(ROOT, 'dist', 'latest');
  const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  for (const [id, e] of Object.entries(man.models)) {
    if (e.status === 'yok') continue;
    const r = readRhg1(fs.readFileSync(path.join(dir, e.file)));
    let filled = 0;
    for (let k = 0; k < r.np; k++) if (Number.isFinite(r.vars.ws[k])) filled++;
    assert.equal(filled, r.h.npts, `${id}: ilk adımda dolu rüzgâr noktası`);
    assert.ok(r.h.nt >= 8, `${id}: adım sayısı`);
  }
});

test.after(() => fs.rmSync(prevOut, { recursive: true, force: true }));
