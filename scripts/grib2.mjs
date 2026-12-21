// Saf Node GRIB2 çözücü (bağımlılık yok) — NOAA GFS / GFS-Wave için gereken alt küme.
//   Bölüm 3: şablon 3.0 (düzenli enlem/boylam)
//   Bölüm 5: 5.0 (basit), 5.2 (karmaşık), 5.3 (karmaşık + uzamsal fark), 5.40 (JPEG2000, scripts/jpeg2000.mjs)
//   Bölüm 6: bit eşlem (0 = var, 255 = yok)
// Değer = (R + X·2^E) / 10^D. Eksik / bit eşlemde 0 olan noktalar NaN.
// Başvuru: WMO FM 92 GRIB Ed. 2 ve NCEP g2clib (comunpack.c, simunpack.c, jpcunpack.c).
import { decodeJ2K } from './jpeg2000.mjs';

const sm16 = (b, o) => { const v = b.readUInt16BE(o); return v & 0x8000 ? -(v & 0x7fff) : v; };
const sm32 = (b, o) => { const v = b.readUInt32BE(o); return v & 0x80000000 ? -(v & 0x7fffffff) : v; };

class Bits {
  constructor(buf, byteOff) { this.b = buf; this.pos = byteOff * 8; }
  read(n) {
    let v = 0;
    while (n > 0) {
      const byte = this.b[this.pos >> 3], off = this.pos & 7, take = Math.min(8 - off, n);
      v = v * 2 ** take + ((byte >> (8 - off - take)) & ((1 << take) - 1));
      this.pos += take; n -= take;
    }
    return v;
  }
  align() { this.pos = Math.ceil(this.pos / 8) * 8; }
}

function parseGrid(s) {
  const tmpl = s.readUInt16BE(12);
  if (tmpl !== 0) throw new Error(`GRIB2: desteklenmeyen ızgara şablonu 3.${tmpl}`);
  const basic = s.readUInt32BE(38), sub = s.readUInt32BE(42);
  const unit = basic === 0 || basic === 0xffffffff || sub === 0xffffffff ? 1e-6 : basic / sub;
  return {
    template: tmpl, ni: s.readUInt32BE(30), nj: s.readUInt32BE(34),
    lat1: sm32(s, 46) * unit, lon1: sm32(s, 50) * unit, lat2: sm32(s, 55) * unit, lon2: sm32(s, 59) * unit,
    di: s.readUInt32BE(63) * unit, dj: s.readUInt32BE(67) * unit, scan: s[71],
  };
}

function parseDrs(s) {
  const template = s.readUInt16BE(9);
  const d = { npts: s.readUInt32BE(5), template, R: s.readFloatBE(11), E: sm16(s, 15), D: sm16(s, 17), nbits: s[19] };
  if (template === 2 || template === 3) {
    Object.assign(d, {
      missOpt: s[22], ng: s.readUInt32BE(31), wRef: s[35], wBits: s[36], lRef: s.readUInt32BE(37), lInc: s[41],
      lLast: s.readUInt32BE(42), lBits: s[46],
    });
    if (template === 3) { d.order = s[47]; d.extra = s[48]; }
  } else if (template === 40) {
    d.compression = s[21];
  } else if (template !== 0) throw new Error(`GRIB2: desteklenmeyen veri şablonu 5.${template}`);
  return d;
}

// Tam sayı dizisi (X) + eksik işaretleri; uzunluk = d.npts
function unpack(d, s7) {
  const n = d.npts, X = new Float64Array(n), miss = new Uint8Array(n);
  if (d.template === 0) {
    if (d.nbits > 0) { const br = new Bits(s7, 5); for (let i = 0; i < n; i++) X[i] = br.read(d.nbits); }
    return { X, miss };
  }
  if (d.template === 40) {
    if (d.nbits === 0) return { X, miss };
    const img = decodeJ2K(s7.subarray(5));
    if (img.data.length !== n) throw new Error(`GRIB2: JPEG2000 nokta sayısı ${img.data.length} ≠ ${n}`);
    X.set(img.data);
    return { X, miss };
  }
  // 5.2 / 5.3
  const br = new Bits(s7, 5);
  let ival1 = 0, ival2 = 0, minsd = 0;
  if (d.template === 3 && d.extra > 0) {
    const nb = d.extra * 8;
    const rd = () => { const sg = br.read(1), v = br.read(nb - 1); return sg ? -v : v; };
    ival1 = rd(); if (d.order === 2) ival2 = rd(); minsd = rd();
  }
  const ng = d.ng, gref = new Float64Array(ng), gw = new Uint8Array(ng), gl = new Float64Array(ng);
  for (let j = 0; j < ng; j++) gref[j] = br.read(d.nbits);
  br.align();
  for (let j = 0; j < ng; j++) gw[j] = br.read(d.wBits) + d.wRef;
  br.align();
  for (let j = 0; j < ng; j++) gl[j] = br.read(d.lBits) * d.lInc + d.lRef;
  gl[ng - 1] = d.lLast;
  br.align();
  let k = 0;
  const m1all = 2 ** d.nbits - 1, m2all = m1all - 1;
  for (let j = 0; j < ng; j++) {
    const w = gw[j], L = gl[j];
    if (k + L > n) throw new Error('GRIB2: grup uzunlukları nokta sayısını aşıyor');
    if (w === 0) {
      let m = 0;
      if (d.missOpt >= 1 && gref[j] === m1all) m = 1; else if (d.missOpt === 2 && gref[j] === m2all) m = 2;
      for (let i = 0; i < L; i++, k++) { X[k] = gref[j]; miss[k] = m; }
    } else {
      const m1 = 2 ** w - 1, m2 = m1 - 1;
      for (let i = 0; i < L; i++, k++) {
        const v = br.read(w);
        if (d.missOpt >= 1 && v === m1) miss[k] = 1;
        else if (d.missOpt === 2 && v === m2) miss[k] = 2;
        else X[k] = v + gref[j];
      }
    }
  }
  if (k !== n) throw new Error(`GRIB2: çözülen ${k} ≠ ${n} nokta`);
  if (d.template === 3) {
    const idx = [];
    for (let i = 0; i < n; i++) if (!miss[i]) idx.push(i);
    if (d.order === 1) {
      if (idx.length) X[idx[0]] = ival1;
      for (let q = 1; q < idx.length; q++) X[idx[q]] = X[idx[q]] + minsd + X[idx[q - 1]];
    } else if (d.order === 2) {
      if (idx.length) X[idx[0]] = ival1;
      if (idx.length > 1) X[idx[1]] = ival2;
      for (let q = 2; q < idx.length; q++) X[idx[q]] = X[idx[q]] + minsd + 2 * X[idx[q - 1]] - X[idx[q - 2]];
    } else throw new Error(`GRIB2: uzamsal fark derecesi ${d.order}`);
  }
  return { X, miss };
}

/** Bir arabellekteki tüm GRIB2 mesajlarını (ve her mesajdaki alanları) çözer. */
export function decodeGrib2(buf) {
  const fields = [];
  let p = 0;
  while (p + 16 <= buf.length) {
    if (buf.toString('ascii', p, p + 4) !== 'GRIB') { p++; continue; }
    if (buf[p + 7] !== 2) throw new Error('GRIB2: sürüm 2 değil');
    const total = Number(buf.readBigUInt64BE(p + 8)), end = p + total;
    if (end > buf.length) throw new Error('GRIB2: mesaj kesik');
    const discipline = buf[p + 6];
    let o = p + 16, grid = null, drs = null, prod = null, bitmap = null, refTime = null;
    while (o < end - 4) {
      const L = buf.readUInt32BE(o), num = buf[o + 4], s = buf.subarray(o, o + L);
      if (L < 5 || o + L > end) throw new Error('GRIB2: bölüm uzunluğu bozuk');
      if (num === 1) refTime = Date.UTC(s.readUInt16BE(12), s[14] - 1, s[15], s[16], s[17], s[18]) / 1000;
      else if (num === 3) grid = parseGrid(s);
      else if (num === 4) prod = { template: s.readUInt16BE(7), category: s[9], number: s[10] };
      else if (num === 5) drs = parseDrs(s);
      else if (num === 6) {
        const ind = s[5];
        if (ind === 0) bitmap = s.subarray(6);
        else if (ind !== 255 && ind !== 254) throw new Error(`GRIB2: bit eşlem göstergesi ${ind}`);
        else if (ind === 255) bitmap = null;
      } else if (num === 7) {
        if (!grid || !drs) throw new Error('GRIB2: 3/5. bölüm eksik');
        const npt = grid.ni * grid.nj;
        const { X, miss } = unpack(drs, s);
        const bs = 2 ** drs.E, ds = 10 ** -drs.D, R = drs.R;
        const values = new Float32Array(npt).fill(NaN);
        let q = 0;
        for (let i = 0; i < npt; i++) {
          if (bitmap && !((bitmap[i >> 3] >> (7 - (i & 7))) & 1)) continue;
          if (q >= X.length) throw new Error('GRIB2: bit eşlem / nokta sayısı uyuşmuyor');
          if (!miss[q]) values[i] = (R + X[q] * bs) * ds;
          q++;
        }
        if (q !== drs.npts) throw new Error(`GRIB2: bit eşlemde ${q} nokta, 5. bölümde ${drs.npts}`);
        fields.push({ discipline, refTime, ...prod && { category: prod.category, number: prod.number }, grid, drsTemplate: drs.template, nbits: drs.nbits, values });
      }
      o += L;
    }
    if (buf.toString('ascii', end - 4, end) !== '7777') throw new Error('GRIB2: 7777 sonu yok');
    p = end;
  }
  return fields;
}

/** Bölüm 5 şablonlarını listeler (tanı için). */
export function drsTemplates(buf) {
  const out = [];
  let p = 0;
  while (p + 16 <= buf.length && buf.toString('ascii', p, p + 4) === 'GRIB') {
    const total = Number(buf.readBigUInt64BE(p + 8));
    let o = p + 16;
    while (o < p + total - 4) { const L = buf.readUInt32BE(o); if (buf[o + 4] === 5) out.push(buf.readUInt16BE(o + 9)); o += L; }
    p += total;
  }
  return out;
}
