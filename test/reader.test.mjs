// node --test test/reader.test.mjs
// Ağsız: build.mjs --mock ile sahte veriden dist üretir, RHG1'i Dart okuyucusunun aynısıyla
// (scripts/rhg1.mjs → readRhg1, app/lib/map/grid_data.dart GridData.fromBinary ile adım adım aynı) okur.
// dist/latest varsa (ör. --points 5 duman testi) onu da okur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRhg1 } from '../scripts/rhg1.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const build = (args) => execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, OPEN_METEO_API_KEY: '' } });

test('sahte tam çalıştırma: 3 model, ICON ufku kesilir, azaltılmış nokta listesi', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rhv-'));
  build(['--mock', '--out', out, '--start', '2026-12-11T00:00Z']);
  const dir = path.join(out, 'latest');
  const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const pts = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'points.json'), 'utf8'));
  assert.equal(man.format_version, 2);
  assert.equal(man.calls.used, 3 * pts.counts.points + pts.counts.sea);
  assert.ok(man.calls.used <= 9500);
  // Sanal saatle ölçülen süre: saatlik sınır nedeniyle en az 1 saat, en çok 3 saat.
  assert.ok(man.duration_s >= 3600 && man.duration_s <= 3 * 3600, `süre ${man.duration_s}`);
  for (const id of ['ecmwf', 'icon', 'gfs']) {
    const e = man.models[id], b = fs.readFileSync(path.join(dir, e.file));
    assert.equal(crypto.createHash('sha256').update(b).digest('hex'), e.sha256);
    assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(dir, e.gz.file))).equals(b));
    const r = readRhg1(b);
    assert.equal(r.h.v, 1);
    assert.equal(r.h.stepHours, 3);
    assert.equal(r.h.nt, id === 'icon' ? 39 : 40);
    assert.equal(e.horizon_hours, (r.h.nt - 1) * 3);
    assert.equal(r.h.times[1] - r.h.times[0], 3 * 3600);
    assert.equal(r.h.model.id, id);
    assert.equal(r.h.npts, pts.counts.points);
    assert.equal(r.h.mask, pts.mask);
    // pmask dışındaki noktalar NaN, içindekiler dolu
    for (let k = 0; k < r.np; k++) assert.equal(Number.isNaN(r.vars.ws[k]), r.pmask[k] === 0);
    const k0 = r.sea[0];
    assert.ok(Number.isFinite(r.vars.wh[k0]) && Number.isFinite(r.vars.sst[k0]));
  }
  fs.rmSync(out, { recursive: true, force: true });
});

test('küçük fixture ızgarası (uygulama testleri için)', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rhv-'));
  build(['--mock', '--out', out, '--start', '2026-12-11T00:00Z', '--points-file', path.join(ROOT, 'test', 'fixtures', 'tiny_points.json')]);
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
    const r = readRhg1(fs.readFileSync(path.join(dir, e.file)));
    let filled = 0;
    for (let k = 0; k < r.np; k++) if (Number.isFinite(r.vars.ws[k])) filled++;
    assert.equal(filled, r.h.npts, `${id}: ilk adımda dolu rüzgâr noktası`);
    assert.ok(r.h.nt >= 8, `${id}: adım sayısı`);
  }
});
