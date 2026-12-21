// node --test test/global.test.mjs
// Ağsız: GRIB2 çözücü (5.0 sentetik, 5.3 gerçek GFS u10, 5.40 JPEG2000 gerçek GFS-Wave), idx ayrıştırma,
// ve global_noaa.mjs'nin "önceki yayını kopyala" yolu (yalnız 127.0.0.1'de yerel sunucu).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeGrib2 } from '../scripts/grib2.mjs';
import { parseIdx, listFiles } from '../scripts/global_noaa.mjs';
import { encodeRhg1 } from '../scripts/rhg1.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures');

// En küçük GRIB2 mesajı: şablon 3.0 + 4.0 + 5.0 (+ isteğe bağlı bit eşlem)
function grib2Simple({ ni, nj, R, E, D, nbits, ints, bitmap }) {
  const sec = (num, body) => { const b = Buffer.alloc(5 + body.length); b.writeUInt32BE(b.length, 0); b[4] = num; body.copy(b, 5); return b; };
  const s1 = Buffer.alloc(16); s1.writeUInt16BE(7, 0); s1.writeUInt16BE(2026, 7); s1[9] = 12; s1[10] = 21; s1[11] = 12;
  const s3 = Buffer.alloc(67); s3.writeUInt32BE(ni * nj, 1); s3.writeUInt16BE(0, 7);
  s3.writeUInt32BE(ni, 25); s3.writeUInt32BE(nj, 29); s3.writeUInt32BE(90e6, 41); s3.writeUInt32BE(0, 45);
  s3.writeUInt32BE((0x80000000 | 90e6) >>> 0, 50); s3.writeUInt32BE(359e6, 54); s3.writeUInt32BE(1e6, 58); s3.writeUInt32BE(1e6, 62);
  const s4 = Buffer.alloc(29); s4[4] = 2; s4[5] = 2; // kategori 2, numara 2 (UGRD)
  const s5 = Buffer.alloc(16); s5.writeUInt32BE(ints.length, 0); s5.writeUInt16BE(0, 4); s5.writeFloatBE(R, 6);
  s5.writeUInt16BE(E < 0 ? 0x8000 | -E : E, 10); s5.writeUInt16BE(D < 0 ? 0x8000 | -D : D, 12); s5[14] = nbits;
  const s6 = bitmap ? Buffer.concat([Buffer.from([0]), Buffer.from(bitmap)]) : Buffer.from([255]);
  const bits = []; for (const x of ints) for (let i = nbits - 1; i >= 0; i--) bits.push((x >> i) & 1);
  const s7 = Buffer.alloc(Math.ceil(bits.length / 8)); bits.forEach((b, i) => { if (b) s7[i >> 3] |= 0x80 >> (i & 7); });
  const body = Buffer.concat([sec(1, s1), sec(3, s3), sec(4, s4), sec(5, s5), sec(6, s6), sec(7, s7), Buffer.from('7777')]);
  const s0 = Buffer.alloc(16); s0.write('GRIB', 0); s0[6] = 0; s0[7] = 2; s0.writeBigUInt64BE(BigInt(16 + body.length), 8);
  return Buffer.concat([s0, body]);
}

test('GRIB2 5.0 (sentetik): değer = (R + X·2^E)/10^D, bit eşlem → NaN, iki mesaj art arda', () => {
  const ni = 4, nj = 3;
  const a = grib2Simple({ ni, nj, R: 100, E: 1, D: 1, nbits: 5, ints: Array.from({ length: 12 }, (_, i) => i * 2) });
  const bm = [0b10110111, 0b11100000]; // 12 noktadan 9'u var
  const b = grib2Simple({ ni, nj, R: -5, E: 0, D: 0, nbits: 4, ints: [1, 2, 3, 4, 5, 6, 7, 8, 9], bitmap: bm });
  const [f1, f2] = decodeGrib2(Buffer.concat([a, b]));
  assert.deepEqual([f1.grid.ni, f1.grid.nj, f1.grid.lat1, f1.grid.lat2, f1.grid.di], [4, 3, 90, -90, 1]);
  assert.equal(f1.refTime, Date.UTC(2026, 11, 21, 12) / 1000);
  assert.deepEqual([f1.discipline, f1.category, f1.number, f1.drsTemplate], [0, 2, 2, 0]);
  f1.values.forEach((v, i) => assert.ok(Math.abs(v - (100 + i * 2 * 2) / 10) < 1e-5));
  const exp = [-4, NaN, -3, -2, NaN, -1, 0, 1, 2, 3, 4, NaN];
  f2.values.forEach((v, i) => (Number.isNaN(exp[i]) ? assert.ok(Number.isNaN(v)) : assert.equal(v, exp[i])));
});

test('GRIB2 5.3 (gerçek GFS 1° u10, 2026-12-21 12Z f006): boyut, aralık, bilinen noktalar', () => {
  const [f] = decodeGrib2(fs.readFileSync(path.join(FIX, 'gfs_u10_20261221_12z_f006.grib2')));
  assert.equal(f.drsTemplate, 3);
  assert.deepEqual([f.grid.ni, f.grid.nj, f.grid.lat1, f.grid.lon1, f.grid.di, f.grid.scan], [360, 181, 90, 0, 1, 0]);
  let mn = Infinity, mx = -Infinity, s = 0;
  for (const x of f.values) { assert.ok(Number.isFinite(x)); mn = Math.min(mn, x); mx = Math.max(mx, x); s += x; }
  assert.ok(mn > -40 && mx < 40, `${mn} … ${mx}`);
  assert.ok(Math.abs(s - 16547.498) < 0.05, `toplam ${s}`);
  const at = (lat, lon) => f.values[(90 - lat) * 360 + ((lon + 360) % 360)];
  // Alize (doğudan esen → u < 0) ve güney batı rüzgârları (u > 0)
  assert.ok(Math.abs(at(20, -60) - -4.689) < 0.01);
  assert.ok(Math.abs(at(-50, 0) - 13.811) < 0.01);
  assert.ok(Math.abs(at(-40, 80) - 7.401) < 0.01);
});

test('GRIB2 5.40 JPEG2000 (gerçek GFS-Wave atlocn 0,16° HTSGW): bit eşlem, aralık, ortalama', () => {
  const [f] = decodeGrib2(fs.readFileSync(path.join(FIX, 'gfswave_atlocn_htsgw_20261221_12z_f006.grib2')));
  assert.equal(f.drsTemplate, 40);
  assert.deepEqual([f.discipline, f.category, f.number], [10, 0, 3]);
  assert.deepEqual([f.grid.ni, f.grid.nj, f.grid.lat1, f.grid.lon1], [301, 331, 55, 260]);
  let n = 0, s = 0, mx = 0;
  for (const x of f.values) if (!Number.isNaN(x)) { n++; s += x; mx = Math.max(mx, x); assert.ok(x >= 0); }
  assert.equal(n, 29419);
  assert.ok(Math.abs(s / n - 1.6204) < 1e-3, `ortalama ${s / n}`);
  assert.ok(mx < 15);
  // Komşu farkları küçük olmalı (çözme hatası gürültü üretir)
  let big = 0;
  for (let j = 0; j < 331; j++) for (let i = 1; i < 301; i++) {
    const a = f.values[j * 301 + i], b = f.values[j * 301 + i - 1];
    if (!Number.isNaN(a) && !Number.isNaN(b) && Math.abs(a - b) > 1.5) big++;
  }
  assert.ok(big < 10, `${big} büyük sıçrama`);
});

test('idx ayrıştırma: tam alan eşleşmesi ve bitiş ofseti', () => {
  const idx = parseIdx('1:0:d=2026122112:UGRD:10 mb:6 hour fcst:\n2:100:d=2026122112:UGRD:10 m above ground:6 hour fcst:\n3:250:d=2026122112:PRATE:surface:0-6 hour ave fcst:\n');
  assert.equal(idx.length, 3);
  assert.deepEqual([idx[1].v, idx[1].lev, idx[1].off, idx[1].end], ['UGRD', '10 m above ground', 100, 249]);
  assert.equal(idx[2].end, null);
  assert.equal(idx.filter((r) => r.v === 'UGRD' && r.lev === '10 m above ground').length, 1);
});

// --- Önceki yayın kopyalama (üretim başarısız → --prev) ---
function fakePrev(dir) {
  const h = { v: 1, fv: 2, grid: { latMin: 0, latMax: 0, lonMin: 0, lonMax: 0, step: 1 }, nlat: 1, nlon: 1, nt: 1, ns: 0, times: [0], vars: [{ k: 'ws', atm: true, scale: 10 }], mask: '0', pmask: '1', npts: 1 };
  const bin = encodeRhg1(h, [Int16Array.from([55])]);
  const m = { format: 'RHG1', format_version: 2, status: 'yeni', attribution: 'NOAA/NCEP GFS (kamu malı)', run_time: '2026-12-21T00:00:00.000Z', steps: 2, times: [0, 10800], step_hours: 3,
    files: { wind: 'gfs_wind.bin.gz', wind_bin: 'gfs_wind.bin', wave: null, wave_bin: null, adim: 'adim/{i3}.bin.gz', blok: 'blok/{bi}_{bj}.bin.gz', blok_size: 10, blok_nbi: 2, blok_nbj: 2 } };
  const files = listFiles(m);
  assert.equal(files.length, 2 + 2 + 4);
  for (const f of files) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), f.endsWith('.gz') ? zlib.gzipSync(bin) : bin); }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
  return files;
}
function serve(root) {
  return new Promise((res) => {
    const srv = http.createServer((req, rsp) => {
      const p = path.join(root, decodeURIComponent(req.url.split('?')[0]));
      if (p.startsWith(root) && fs.existsSync(p) && fs.statSync(p).isFile()) { rsp.writeHead(200); rsp.end(fs.readFileSync(p)); }
      else { rsp.writeHead(404); rsp.end(); }
    }).listen(0, '127.0.0.1', () => res(srv));
  });
}
function run(args, env) {
  return new Promise((res) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'scripts', 'global_noaa.mjs'), ...args], { env: { ...process.env, ...env } });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => res({ code, out }));
  });
}

test('üretim başarısız: --prev varsa önceki yayın kopyalanır (çıkış 0), yoksa çıkış ≠ 0', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rhg-'));
  const files = fakePrev(path.join(root, 'prev'));
  const srv = await serve(root);
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const env = { GFS_BASE_URL: `${url}/yok` }; // GFS yerine 404 döndüren adres
    const out1 = path.join(root, 'out1', 'global');
    const r1 = await run(['--out', out1, '--steps', '1'], env);
    assert.notEqual(r1.code, 0, r1.out);
    assert.ok(!fs.existsSync(out1));
    const out2 = path.join(root, 'out2', 'global');
    const r2 = await run(['--out', out2, '--steps', '1', '--prev', `${url}/prev/`], env);
    assert.equal(r2.code, 0, r2.out);
    for (const f of files) assert.ok(fs.existsSync(path.join(out2, f)), f);
    const m = JSON.parse(fs.readFileSync(path.join(out2, 'manifest.json'), 'utf8'));
    assert.equal(m.status, 'önceki');
    assert.match(m.reason, /GFS/);
    const r3 = await run(['--out', path.join(root, 'out3', 'global'), '--prev', `${url}/olmayan/`], env);
    assert.notEqual(r3.code, 0, r3.out);
  } finally { srv.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
