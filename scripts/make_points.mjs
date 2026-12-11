// Nokta listesini (config/points.json) mevcut bir RHG1 dosyasının kara/deniz maskesinden üretir.
// Bir kez yerelde çalıştırılır, sonuç depoya işlenir; günlük iş API'ye maske sorgusu ATMAZ.
//
//   node scripts/make_points.mjs <akdeniz_grid.bin> [config/points.json]
//
// Kural: deniz noktası = maskede 1 (Marine wave_height/SST dolu). Atmosfer noktası = deniz noktası
// + 8 komşusundan biri deniz olan kara noktası (1 hücre kıyı bandı; kıyıdaki her deniz hücresinin
// 4 köşesi de veri taşır, bilineer ara değer bozulmaz).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRhg1 } from './rhg1.mjs';

const [src, outArg] = process.argv.slice(2);
if (!src) {
  console.error('kullanım: node scripts/make_points.mjs <rhg1.bin> [çıktı.json]');
  process.exit(1);
}
const { h, mask } = readRhg1(fs.readFileSync(src));
const { nlat, nlon, grid } = h;
const pmask = new Uint8Array(nlat * nlon);
for (let i = 0; i < nlat; i++) {
  for (let j = 0; j < nlon; j++) {
    let s = 0;
    for (let a = -1; a <= 1 && !s; a++) {
      for (let b = -1; b <= 1; b++) {
        const ii = i + a, jj = j + b;
        if (ii >= 0 && jj >= 0 && ii < nlat && jj < nlon && mask[ii * nlon + jj]) { s = 1; break; }
      }
    }
    pmask[i * nlon + j] = s;
  }
}
const nSea = mask.reduce((s, x) => s + x, 0), nPts = pmask.reduce((s, x) => s + x, 0);
const out = {
  note: 'Deniz maskesi: Marine wave_height/SST dolu noktalar. pmask: deniz + 8 komşulu 1 hücre kıyı bandı.',
  derivedFrom: path.basename(src),
  grid: { latMin: grid.latMin, latMax: grid.latMax, lonMin: grid.lonMin, lonMax: grid.lonMax, step: grid.step },
  nlat, nlon,
  counts: { total: nlat * nlon, sea: nSea, points: nPts },
  mask: Array.from(mask).join(''),
  pmask: Array.from(pmask).join(''),
};
const dst = outArg || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config', 'points.json');
fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.writeFileSync(dst, JSON.stringify(out, null, 1) + '\n');
console.log(`yazıldı ${dst}: toplam ${nlat * nlon}, deniz ${nSea}, atmosfer noktası ${nPts}`);
