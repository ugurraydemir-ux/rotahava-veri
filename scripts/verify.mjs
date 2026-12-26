// Yayın öncesi denetim: manifest var mı, her dosya var mı, boyutu/sha256'sı tutuyor mu, RHG1 okunuyor mu.
//   node scripts/verify.mjs dist/latest [--min-bytes 500000] [--require ecmwf,icon,gfs]
// Kural: en az bir model "yeni" olmalı; "önceki" modellerin dosyası da denetlenir; "yok" atlanır.
// --require verilirse o modeller "yeni" ya da "önceki" olmalı.
// Hata → çıkış kodu 1 (iş başarısız olur, GitHub Pages'teki önceki yayın kalır).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { readRhg1 } from './rhg1.mjs';

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--')) || 'dist/latest';
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const minBytes = +opt('--min-bytes', 500000);
const required = opt('--require', '').split(',').filter(Boolean);
const errors = [];
const fail = (m) => errors.push(m);

const mf = path.join(dir, 'manifest.json');
if (!fs.existsSync(mf)) {
  console.error(`HATA: ${mf} yok`);
  process.exit(1);
}
const man = JSON.parse(fs.readFileSync(mf, 'utf8'));
if (man.format !== 'RHG1' || !man.format_version) fail('manifest biçim alanları eksik');
if (!man.attribution?.includes('Open-Meteo')) fail('manifest atıf (attribution) eksik');
const STATUSES = ['yeni', 'önceki', 'yok'];
const models = Object.entries(man.models || {});
for (const [id, e] of models) if (!STATUSES.includes(e.status)) fail(`${id}: geçersiz durum ${e.status}`);
if (!models.some(([, e]) => e.status === 'yeni')) fail('hiç "yeni" model yok');
for (const id of required) if (!man.models?.[id] || man.models[id].status === 'yok') fail(`manifestte ${id} yok`);
for (const [id, e] of models) {
  if (e.status === 'yok') { console.log(`${id}: yok (${e.reason ?? '?'})`); continue; }
  const f = path.join(dir, e.file);
  if (!fs.existsSync(f)) { fail(`${id}: ${e.file} yok`); continue; }
  const b = fs.readFileSync(f);
  if (b.length < minBytes) fail(`${id}: ${b.length} B < ${minBytes} B (çok küçük)`);
  if (b.length !== e.size) fail(`${id}: boyut ${b.length} ≠ manifest ${e.size}`);
  if (crypto.createHash('sha256').update(b).digest('hex') !== e.sha256) fail(`${id}: sha256 tutmuyor`);
  for (const k of ['run_time', 'generated_at', 'horizon_hours', 'step_hours', 'attribution', 'format_version']) if (!(k in e)) fail(`${id}: manifestte ${k} yok`);
  try {
    const r = readRhg1(b);
    if (r.h.nt < 8) fail(`${id}: yalnız ${r.h.nt} adım`);
    if (r.h.nt !== e.steps) fail(`${id}: adım sayısı manifestle tutmuyor`);
    console.log(`${id} [${e.status}]: ${b.length} B, ${r.h.nt} adım × ${r.h.stepHours} sa, nokta ${r.h.npts}, deniz ${r.h.ns}, run ${e.run_time}`);
  } catch (err) {
    fail(`${id}: RHG1 okunamadı: ${err.message}`);
  }
  if (e.kiyi) {
    const kb = fs.existsSync(path.join(dir, e.kiyi.file)) ? fs.readFileSync(path.join(dir, e.kiyi.file)) : Buffer.alloc(0);
    if (kb.length !== e.kiyi.size || crypto.createHash('sha256').update(kb).digest('hex') !== e.kiyi.sha256) fail(`${id}: kıyı dosyası tutmuyor`);
    else {
      const k = readRhg1(kb).h;
      if (k.agirlik?.length !== k.nlat * k.nlon) fail(`${id}: kıyı ağırlığı eksik`);
      console.log(`${id} kıyı: ${kb.length} B (gz ${e.kiyi.gz.size}), nokta ${k.npts}, deniz ${k.ns}, ${k.grid.step}°`);
    }
  }
  if (e.gz) {
    const gf = path.join(dir, e.gz.file);
    if (!fs.existsSync(gf)) fail(`${id}: ${e.gz.file} yok`);
    else if (!zlib.gunzipSync(fs.readFileSync(gf)).equals(b)) fail(`${id}: gz içeriği .bin ile aynı değil`);
  }
}
if (errors.length) {
  for (const e of errors) console.error('HATA:', e);
  process.exit(1);
}
console.log('denetim tamam');
