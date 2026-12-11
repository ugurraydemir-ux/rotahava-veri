// RHG1 ikili ızgara biçimi: yazıcı + okuyucu (bağımlılık yok).
//
// Yerleşim (little-endian, v1 ile AYNI; eski uygulama sürümleri dosyayı okumaya devam eder):
//   "RHG1" | uint32 başlık uzunluğu | başlık JSON (UTF-8) | 0-1 bayt dolgu (2'ye hizalı)
//   | Int16 bloklar, başlıktaki `vars` sırasıyla.
//   atm değişkenleri NT×NP (tüm ızgara), deniz değişkenleri NT×NS (yalnız `mask`ta 1 olan noktalar,
//   satır-sütun sırasıyla). Değer = ham / scale; -32768 = veri yok.
//
// Biçim sürümü 2 (başlıkta `fv: 2`) ek alanları – eski okuyucular yok sayar:
//   pmask       NP karakterlik "0/1" dizgisi: atmosfer verisi ÇEKİLEN noktalar (deniz + 1 hücre kıyı bandı).
//               pmask'ta 0 olan noktaların atm değerleri -32768'dir (uygulamada NaN → çizilmez).
//   npts        pmask'taki 1 sayısı.
//   stepHours   zaman adımı (saat), ör. 3.
//   horizonHours ilk ile son adım arası saat.
//   model       { id, apiModel, name, resolution, runInit, runAvailable }
//   attribution kaynak gösterimi.
export const NODATA = -32768;

export function encodeRhg1(header, blocks) {
  const hb = Buffer.from(JSON.stringify(header), 'utf8');
  const padN = (8 + hb.length) % 2;
  const pre = Buffer.alloc(8 + hb.length + padN);
  pre.write('RHG1', 0, 'ascii');
  pre.writeUInt32LE(hb.length, 4);
  hb.copy(pre, 8);
  return Buffer.concat([pre, ...blocks.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength))]);
}

/// Dart `GridData.fromBinary` (app/lib/map/grid_data.dart) ile adım adım aynı okuma.
/// Ek olarak dosya boyunu ve fv2 alanlarını (pmask) doğrular.
export function readRhg1(buf) {
  if (buf.length < 8 || buf.toString('ascii', 0, 4) !== 'RHG1') throw new Error('RHG1 başlığı yok');
  const hl = buf.readUInt32LE(4);
  const h = JSON.parse(buf.toString('utf8', 8, 8 + hl));
  const { nlat, nlon, nt, ns } = h;
  const np = nlat * nlon;
  const mask = Uint8Array.from(h.mask, (c) => (c === '1' ? 1 : 0));
  const sea = [];
  for (let k = 0; k < np; k++) if (mask[k] === 1) sea.push(k);
  if (sea.length !== ns) throw new Error('maske ile deniz sayısı uyuşmuyor');
  let off = 8 + hl + ((8 + hl) % 2);
  const vars = {};
  for (const v of h.vars) {
    const n = v.atm ? np : ns;
    const out = new Float32Array(nt * np).fill(NaN);
    for (let t = 0; t < nt; t++) {
      const base = off + t * n * 2, ob = t * np;
      for (let q = 0; q < n; q++) {
        const x = buf.readInt16LE(base + q * 2);
        if (x !== NODATA) out[ob + (v.atm ? q : sea[q])] = x / v.scale;
      }
    }
    vars[v.k] = out;
    off += nt * n * 2;
  }
  if (off !== buf.length) throw new Error(`dosya boyu tutmuyor: beklenen ${off}, gerçek ${buf.length}`);
  let pmask = null;
  if (h.pmask != null) {
    if (h.pmask.length !== np) throw new Error('pmask uzunluğu NP değil');
    pmask = Uint8Array.from(h.pmask, (c) => (c === '1' ? 1 : 0));
    if (h.npts != null && pmask.reduce((s, x) => s + x, 0) !== h.npts) throw new Error('npts tutmuyor');
  }
  if (h.times.length !== nt) throw new Error('times uzunluğu nt değil');
  return { h, np, mask, sea, pmask, vars };
}
