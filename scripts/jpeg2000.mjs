// Saf Node JPEG2000 (ham kod akışı, J2K) çözücü — yalnız GRIB2 şablon 5.40'ın kullandığı alt küme.
// Desteklenen: tek bileşen, çok döşeme, LRCP/RLCP/RPCL ilerleme, çok katman, bölgecikler (precinct),
// 5/3 tersinir dalgacık (kayıpsız), kod bloğu stilleri: bağlam sıfırlama (0x02),
// bölüt sembolü (0x20). Desteklenmeyen: aritmetik atlama (0x01), her geçişte sonlandırma (0x04),
// dikey nedensel (0x08), 9/7 dalgacık (kayıplı), çok bileşen / renk dönüşümü, ROI. Desteklenmeyen durumda hata fırlatır.
// Başvuru: ITU-T T.800 (ISO/IEC 15444-1) Ek B (yerleşim), C (MQ), D (EBCOT), F (DWT).

// ---- MQ aritmetik çözücü (Ek C, Tablo C.2) ----
const QE = [
  [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0], [0x0521, 5, 29, 0], [0x0221, 38, 33, 0],
  [0x5601, 7, 6, 1], [0x5401, 8, 14, 0], [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0],
  [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0], [0x5601, 15, 14, 1], [0x5401, 16, 14, 0], [0x5101, 17, 15, 0], [0x4801, 18, 16, 0],
  [0x3801, 19, 17, 0], [0x3401, 20, 18, 0], [0x3001, 21, 19, 0], [0x2801, 22, 19, 0], [0x2401, 23, 20, 0], [0x2201, 24, 21, 0],
  [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0], [0x1201, 29, 26, 0], [0x1101, 30, 27, 0],
  [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0], [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0],
  [0x0221, 37, 34, 0], [0x0141, 38, 35, 0], [0x0111, 39, 36, 0], [0x0085, 40, 37, 0], [0x0049, 41, 38, 0], [0x0025, 42, 39, 0],
  [0x0015, 43, 40, 0], [0x0009, 44, 41, 0], [0x0005, 45, 42, 0], [0x0001, 45, 43, 0], [0x5601, 46, 46, 0],
];

class MQDecoder {
  constructor(data) {
    // Sona 0xFF 0xFF eklenir: akış bitince çözücü 1 bitleriyle beslenir (C.3.4).
    this.d = data; this.end = data.length - 2; this.bp = 0;
    this.chigh = data[0]; this.clow = 0;
    this.byteIn();
    this.chigh = ((this.chigh << 7) & 0xffff) | ((this.clow >> 9) & 0x7f);
    this.clow = (this.clow << 7) & 0xffff;
    this.ct -= 7;
    this.a = 0x8000;
  }
  byteIn() {
    const d = this.d; let bp = this.bp;
    if (d[bp] === 0xff) {
      if (d[bp + 1] > 0x8f) { this.clow += 0xff00; this.ct = 8; }
      else { bp++; this.clow += d[bp] << 9; this.ct = 7; this.bp = bp; }
    } else {
      bp++;
      this.clow += bp < this.end ? d[bp] << 8 : 0xff00;
      this.ct = 8; this.bp = bp;
    }
    if (this.clow > 0xffff) { this.chigh += this.clow >> 16; this.clow &= 0xffff; }
  }
  decode(cx, i) {
    let idx = cx[i] >> 1, mps = cx[i] & 1;
    const q = QE[idx], qe = q[0];
    let d, a = this.a - qe;
    if (this.chigh < qe) {
      if (a < qe) { a = qe; d = mps; idx = q[1]; }
      else { a = qe; d = 1 ^ mps; if (q[3] === 1) mps = d; idx = q[2]; }
    } else {
      this.chigh -= qe;
      if ((a & 0x8000) !== 0) { this.a = a; return mps; }
      if (a < qe) { d = 1 ^ mps; if (q[3] === 1) mps = d; idx = q[2]; }
      else { d = mps; idx = q[1]; }
    }
    do {
      if (this.ct === 0) this.byteIn();
      a <<= 1;
      this.chigh = ((this.chigh << 1) & 0xffff) | ((this.clow >> 15) & 1);
      this.clow = (this.clow << 1) & 0xffff;
      this.ct--;
    } while ((a & 0x8000) === 0);
    this.a = a;
    cx[i] = (idx << 1) | mps;
    return d;
  }
}

// ---- Paket başlığı bit okuyucu (B.10.1: 0xFF'den sonra bit doldurma) ----
class BitReader {
  constructor(d, pos, end) { this.d = d; this.pos = pos; this.end = end; this.buf = 0; this.n = 0; this.skip = false; }
  bit() {
    if (this.n === 0) {
      if (this.pos >= this.end) throw new Error('J2K: paket başlığı veri sonunu aştı');
      const b = this.d[this.pos++];
      if (this.skip) { this.buf = b & 0x7f; this.n = 7; } else { this.buf = b; this.n = 8; }
      this.skip = b === 0xff;
    }
    this.n--;
    return (this.buf >> this.n) & 1;
  }
  bits(k) { let v = 0; while (k-- > 0) v = (v << 1) | this.bit(); return v; }
  align() { this.n = 0; if (this.skip) { this.pos++; this.skip = false; } }
}

// ---- Etiket ağacı (B.10.2) ----
class TagTree {
  constructor(w, h) {
    this.levels = [];
    for (;;) {
      const n = w * h;
      this.levels.push({ w, h, low: new Int32Array(n), val: new Int32Array(n).fill(0x7fffffff) });
      if (n === 1) break;
      w = Math.ceil(w / 2); h = Math.ceil(h / 2);
    }
  }
  // Yaprağın değeri < t mi? (gerekli bitleri okur)
  decode(br, x, y, t) {
    const path = [];
    for (let l = 0; l < this.levels.length; l++) { path.push(y * this.levels[l].w + x); x >>= 1; y >>= 1; }
    let low = 0, L, k;
    for (let l = this.levels.length - 1; l >= 0; l--) {
      L = this.levels[l]; k = path[l];
      if (low > L.low[k]) L.low[k] = low; else low = L.low[k];
      while (low < t && low < L.val[k]) { if (br.bit()) L.val[k] = low; else low++; }
      L.low[k] = low;
    }
    return L.val[k] < t;
  }
  value(br, x, y) { let t = 1; while (!this.decode(br, x, y, t)) t++; return t - 1; }
}

// ---- EBCOT katman 1 (Ek D) ----
const CTX_RL = 17, CTX_UNI = 18;
// Sıfır kodlama bağlamı: [bant türü][h][v][d] → bağlam (Tablo D.1). bant: 0=LL/LH, 1=HL, 2=HH
const ZC = (() => {
  const t = new Uint8Array(3 * 3 * 3 * 5);
  for (let b = 0; b < 3; b++) for (let h0 = 0; h0 < 3; h0++) for (let v0 = 0; v0 < 3; v0++) for (let d = 0; d < 5; d++) {
    let c;
    if (b === 2) {
      const hv = h0 + v0;
      if (d >= 3) c = 8; else if (d === 2) c = hv >= 1 ? 7 : 6; else if (d === 1) c = hv >= 2 ? 5 : hv === 1 ? 4 : 3;
      else c = hv >= 2 ? 2 : hv === 1 ? 1 : 0;
    } else {
      const h = b === 1 ? v0 : h0, v = b === 1 ? h0 : v0;
      if (h === 2) c = 8; else if (h === 1) c = v >= 1 ? 7 : d >= 1 ? 6 : 5;
      else c = v === 2 ? 4 : v === 1 ? 3 : d >= 2 ? 2 : d === 1 ? 1 : 0;
    }
    t[((b * 3 + h0) * 3 + v0) * 5 + d] = c;
  }
  return t;
})();

function decodeCodeblock(data, w, h, bandType, numPasses, msb, style, out, ow, ox, oy) {
  // data: kod bloğu baytları (+0xFF 0xFF dolgu), msb: en üst kodlanan bit düzlemi (0 tabanlı)
  if (style & 0x0d) throw new Error(`J2K: desteklenmeyen kod bloğu stili 0x${style.toString(16)}`);
  const W = w + 2, n = W * (h + 2);
  const sig = new Uint8Array(n), sign = new Uint8Array(n), visited = new Uint8Array(n), refined = new Uint8Array(n);
  const mag = new Int32Array(w * h);
  const cx = new Uint8Array(19);
  const reset = () => { cx.fill(0); cx[0] = 4 << 1; cx[CTX_RL] = 3 << 1; cx[CTX_UNI] = 46 << 1; };
  reset();
  const mq = new MQDecoder(data);
  const ctxZC = (p) => {
    const hh = sig[p - 1] + sig[p + 1], vv = sig[p - W] + sig[p + W];
    const dd = sig[p - W - 1] + sig[p - W + 1] + sig[p + W - 1] + sig[p + W + 1];
    return ZC[((bandType * 3 + hh) * 3 + vv) * 5 + dd];
  };
  const contrib = (q) => (sig[q] ? (sign[q] ? -1 : 1) : 0);
  const decodeSign = (p) => {
    let H = contrib(p - 1) + contrib(p + 1), V = contrib(p - W) + contrib(p + W);
    H = H > 0 ? 1 : H < 0 ? -1 : 0; V = V > 0 ? 1 : V < 0 ? -1 : 0;
    let c, x = 0;
    if (H === 1) c = V === 1 ? 13 : V === 0 ? 12 : 11;
    else if (H === 0) { c = V === 0 ? 9 : 10; if (V === -1) x = 1; }
    else { c = V === 1 ? 11 : V === 0 ? 12 : 13; x = 1; }
    return mq.decode(cx, c) ^ x;
  };
  const hasSigNb = (p) => sig[p - 1] | sig[p + 1] | sig[p - W] | sig[p + W] | sig[p - W - 1] | sig[p - W + 1] | sig[p + W - 1] | sig[p + W + 1];
  let bp = msb, pass = 2; // ilk geçiş temizleme
  for (let k = 0; k < numPasses; k++) {
    if (bp < 0) break;
    const one = 1 << bp;
    if (pass === 0) { // anlamlılık yayılımı
      for (let y0 = 0; y0 < h; y0 += 4) for (let x = 0; x < w; x++) for (let y = y0; y < Math.min(y0 + 4, h); y++) {
        const p = (y + 1) * W + x + 1;
        if (sig[p] || !hasSigNb(p)) continue;
        visited[p] = 1;
        if (mq.decode(cx, ctxZC(p))) { sign[p] = decodeSign(p); sig[p] = 1; mag[y * w + x] |= one; }
      }
    } else if (pass === 1) { // büyüklük iyileştirme
      for (let y0 = 0; y0 < h; y0 += 4) for (let x = 0; x < w; x++) for (let y = y0; y < Math.min(y0 + 4, h); y++) {
        const p = (y + 1) * W + x + 1;
        if (!sig[p] || visited[p]) continue;
        const c = refined[p] ? 16 : hasSigNb(p) ? 15 : 14;
        refined[p] = 1;
        if (mq.decode(cx, c)) mag[y * w + x] |= one;
      }
    } else { // temizleme
      for (let y0 = 0; y0 < h; y0 += 4) for (let x = 0; x < w; x++) {
        let y = y0;
        if (y0 + 3 < h) {
          let all = true;
          for (let r = 0; r < 4 && all; r++) { const p = (y0 + r + 1) * W + x + 1; if (sig[p] || visited[p] || hasSigNb(p)) all = false; }
          if (all) {
            if (!mq.decode(cx, CTX_RL)) continue;
            const r = (mq.decode(cx, CTX_UNI) << 1) | mq.decode(cx, CTX_UNI);
            y = y0 + r;
            const p = (y + 1) * W + x + 1;
            sign[p] = decodeSign(p); sig[p] = 1; mag[y * w + x] |= one;
            y++;
          }
        }
        for (; y < Math.min(y0 + 4, h); y++) {
          const p = (y + 1) * W + x + 1;
          if (sig[p] || visited[p]) continue;
          if (mq.decode(cx, ctxZC(p))) { sign[p] = decodeSign(p); sig[p] = 1; mag[y * w + x] |= one; }
        }
      }
      if (style & 0x20) { // bölüt sembolü 1010
        let s = 0; for (let i = 0; i < 4; i++) s = (s << 1) | mq.decode(cx, CTX_UNI);
        if (s !== 0xa) throw new Error('J2K: bölüt sembolü hatalı');
      }
      visited.fill(0);
      bp--;
    }
    if (style & 0x02) reset();
    pass = pass === 2 ? 0 : pass + 1;
  }
  // Eksik düzlemler için orta nokta (kayıpsızda bp = -1, ekleme yok)
  const half = bp >= 0 ? 2 ** bp : 0; // kesik akışta orta nokta
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = mag[y * w + x];
    if (m === 0) { out[(oy + y) * ow + ox + x] = 0; continue; }
    m += half;
    out[(oy + y) * ow + ox + x] = sign[(y + 1) * W + x + 1] ? -m : m;
  }
}

// ---- Ters DWT (Ek F, 5/3 tersinir) ----
function mirror(k, n) { const L = 2 * (n - 1); k = ((k % L) + L) % L; return k < n ? k : L - k; }
function lift53(a, off, stride, n, i0) {
  // Yerinde 1B 5/3 tersinir sentez (F.3.8.1); a[off + k*stride], k=0..n-1, mutlak konum i0+k
  if (n === 1) { if (i0 & 1) a[off] = Math.floor(a[off] / 2); return; }
  const P = 2, X = new Float64Array(n + 2 * P);
  for (let k = 0; k < n + 2 * P; k++) X[k] = a[off + mirror(k - P, n) * stride];
  for (let k = 1; k < n + 2 * P - 1; k++) if (((i0 + k - P) & 1) === 0) X[k] -= Math.floor((X[k - 1] + X[k + 1] + 2) / 4);
  for (let k = P; k < n + P; k++) if (((i0 + k - P) & 1) === 1) X[k] += Math.floor((X[k - 1] + X[k + 1]) / 2);
  for (let k = 0; k < n; k++) a[off + k * stride] = X[k + P];
}

// ---- Kod akışı ----
function parseCod(d, p, L) {
  const scod = d[p], prog = d[p + 1], layers = d.readUInt16BE(p + 2), mct = d[p + 4];
  const nl = d[p + 5], xcb = (d[p + 6] & 0xf) + 2, ycb = (d[p + 7] & 0xf) + 2, style = d[p + 8], wt = d[p + 9];
  const pp = [];
  for (let r = 0; r <= nl; r++) pp.push(scod & 1 ? [d[p + 10 + r] & 0xf, d[p + 10 + r] >> 4] : [15, 15]);
  return { scod, prog, layers, mct, nl, xcb, ycb, style, wt, pp };
}
function parseQcd(d, p, L) {
  const s = d[p], g = s >> 5, st = s & 0x1f, eps = [], mu = [];
  if (st === 0) for (let i = 1; i < L; i++) { eps.push(d[p + i] >> 3); mu.push(0); }
  else if (st === 1) { const v = d.readUInt16BE(p + 1); eps.push(v >> 11); mu.push(v & 0x7ff); }
  else for (let i = 1; i + 1 < L; i += 2) { const v = d.readUInt16BE(p + i); eps.push(v >> 11); mu.push(v & 0x7ff); }
  return { g, st, eps, mu };
}

export function decodeJ2K(buf) {
  const d = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (d.readUInt16BE(0) !== 0xff4f) throw new Error('J2K: SOC yok');
  let p = 2, siz = null, cod = null, qcd = null;
  const tiles = new Map();
  while (p < d.length) {
    const m = d.readUInt16BE(p);
    if (m === 0xffd9) break;
    const L = d.readUInt16BE(p + 2), q = p + 4;
    if (m === 0xff51) {
      siz = { X: d.readUInt32BE(q + 2), Y: d.readUInt32BE(q + 6), XO: d.readUInt32BE(q + 10), YO: d.readUInt32BE(q + 14),
        XT: d.readUInt32BE(q + 18), YT: d.readUInt32BE(q + 22), XTO: d.readUInt32BE(q + 26), YTO: d.readUInt32BE(q + 30),
        C: d.readUInt16BE(q + 34), ssiz: d[q + 36], xr: d[q + 37], yr: d[q + 38] };
      if (siz.C !== 1 || siz.xr !== 1 || siz.yr !== 1) throw new Error('J2K: yalnız tek bileşen desteklenir');
      p += 2 + L;
    } else if (m === 0xff52) { cod = parseCod(d, q, L - 2); p += 2 + L; }
    else if (m === 0xff5c) { qcd = parseQcd(d, q, L - 2); p += 2 + L; }
    else if (m === 0xff90) { // SOT
      const isot = d.readUInt16BE(q), psot = d.readUInt32BE(q + 2);
      const end = psot ? p + psot : d.length - 2;
      let t = tiles.get(isot);
      if (!t) { t = { cod, qcd, parts: [] }; tiles.set(isot, t); }
      let r = p + 2 + L;
      while (d.readUInt16BE(r) !== 0xff93) { // SOD'a kadar döşeme başlığı
        const m2 = d.readUInt16BE(r), L2 = d.readUInt16BE(r + 2);
        if (m2 === 0xff52) t.cod = parseCod(d, r + 4, L2 - 2);
        else if (m2 === 0xff5c || m2 === 0xff5d) {
          // QCC (0xff5d): tek bileşende Cqcc (1 bayt) atlanır
          t.qcd = m2 === 0xff5c ? parseQcd(d, r + 4, L2 - 2) : parseQcd(d, r + 5, L2 - 3);
        } else if (m2 === 0xff53) throw new Error('J2K: COC desteklenmez');
        r += 2 + L2;
      }
      t.parts.push(d.subarray(r + 2, end));
      p = end;
    } else if ((m & 0xff00) === 0xff00) p += 2 + L; // COM, TLM vb. atla
    else throw new Error('J2K: bozuk işaretçi');
  }
  if (!siz || !cod || !qcd) throw new Error('J2K: ana başlık eksik');
  const W = siz.X - siz.XO, H = siz.Y - siz.YO;
  const img = new Float64Array(W * H);
  const ntx = Math.ceil((siz.X - siz.XTO) / siz.XT), nty = Math.ceil((siz.Y - siz.YTO) / siz.YT);
  for (const [ti, t] of tiles) {
    const tpx = ti % ntx, tpy = Math.floor(ti / ntx);
    const tx0 = Math.max(siz.XTO + tpx * siz.XT, siz.XO), tx1 = Math.min(siz.XTO + (tpx + 1) * siz.XT, siz.X);
    const ty0 = Math.max(siz.YTO + tpy * siz.YT, siz.YO), ty1 = Math.min(siz.YTO + (tpy + 1) * siz.YT, siz.Y);
    const data = t.parts.length === 1 ? t.parts[0] : Buffer.concat(t.parts);
    const tile = decodeTile(data, t.cod, t.qcd, tx0, tx1, ty0, ty1, siz);
    const tw = tx1 - tx0;
    for (let y = ty0; y < ty1; y++) for (let x = tx0; x < tx1; x++) img[(y - siz.YO) * W + (x - siz.XO)] = tile[(y - ty0) * tw + (x - tx0)];
  }
  if (ntx * nty !== tiles.size) throw new Error('J2K: eksik döşeme');
  const prec = (siz.ssiz & 0x7f) + 1, signed = siz.ssiz & 0x80;
  if (!signed) for (let i = 0; i < img.length; i++) img[i] += 1 << (prec - 1);
  return { width: W, height: H, data: img };
}

function decodeTile(data, cod, qcd, tx0, tx1, ty0, ty1, siz) {
  const { nl, prog, layers } = cod;
  if (![0, 1, 2].includes(prog)) throw new Error(`J2K: desteklenmeyen ilerleme sırası ${prog}`);
  if (prog === 2 && layers > 1) throw new Error('J2K: RPCL çok katmanla desteklenmez');
  if (cod.wt !== 1 || qcd.st !== 0) throw new Error('J2K: yalnız 5/3 tersinir (kayıpsız) dalgacık desteklenir');
  const ceilDiv = (a, b) => Math.ceil(a / b);
  const res = [];
  let bandIdx = 0;
  for (let r = 0; r <= nl; r++) {
    const s = 2 ** (nl - r);
    const R = { x0: ceilDiv(tx0, s), x1: ceilDiv(tx1, s), y0: ceilDiv(ty0, s), y1: ceilDiv(ty1, s), bands: [] };
    const [ppx, ppy] = cod.pp[r];
    R.ppx = ppx; R.ppy = ppy;
    R.npw = R.x1 > R.x0 ? Math.ceil(R.x1 / 2 ** ppx) - Math.floor(R.x0 / 2 ** ppx) : 0;
    R.nph = R.y1 > R.y0 ? Math.ceil(R.y1 / 2 ** ppy) - Math.floor(R.y0 / 2 ** ppy) : 0;
    const types = r === 0 ? [[0, 0, 0]] : [[1, 0, 1], [0, 1, 0], [1, 1, 2]]; // [xo, yo, bantTürü]: HL, LH, HH
    const n = r === 0 ? nl : nl - r + 1;
    const xcb = Math.min(cod.xcb, r === 0 ? ppx : ppx - 1), ycb = Math.min(cod.ycb, r === 0 ? ppy : ppy - 1);
    const pbx = r === 0 ? ppx : ppx - 1, pby = r === 0 ? ppy : ppy - 1;
    for (const [xo, yo, bt] of types) {
      const sn = 2 ** n, h1 = r === 0 ? 0 : 2 ** (n - 1);
      const B = { xo, yo, bt, x0: ceilDiv(tx0 - h1 * xo, sn), x1: ceilDiv(tx1 - h1 * xo, sn), y0: ceilDiv(ty0 - h1 * yo, sn), y1: ceilDiv(ty1 - h1 * yo, sn) };
      const qi = qcd.st === 1 ? 0 : bandIdx;
      const eps = qcd.st === 1 ? qcd.eps[0] - (nl - n) : qcd.eps[qi];
      B.mb = qcd.g + eps - 1;
      B.w = B.x1 - B.x0; B.h = B.y1 - B.y0;
      B.coef = new Float64Array(Math.max(0, B.w * B.h));
      // kod blokları bölgeciklere
      B.prec = new Map();
      if (B.w > 0 && B.h > 0) {
        const cx0 = Math.floor(B.x0 / 2 ** xcb), cx1 = Math.ceil(B.x1 / 2 ** xcb);
        const cy0 = Math.floor(B.y0 / 2 ** ycb), cy1 = Math.ceil(B.y1 / 2 ** ycb);
        const px0 = Math.floor(B.x0 / 2 ** pbx), py0 = Math.floor(B.y0 / 2 ** pby);
        for (let cy = cy0; cy < cy1; cy++) for (let cx = cx0; cx < cx1; cx++) {
          const bx0 = Math.max(cx * 2 ** xcb, B.x0), bx1 = Math.min((cx + 1) * 2 ** xcb, B.x1);
          const by0 = Math.max(cy * 2 ** ycb, B.y0), by1 = Math.min((cy + 1) * 2 ** ycb, B.y1);
          const pi = Math.floor(bx0 / 2 ** pbx) - px0, pj = Math.floor(by0 / 2 ** pby) - py0;
          const pk = pj * R.npw + pi;
          let P = B.prec.get(pk);
          if (!P) { P = { cbs: [], cxmin: Infinity, cymin: Infinity, cxmax: -1, cymax: -1 }; B.prec.set(pk, P); }
          P.cbs.push({ cx, cy, x0: bx0, x1: bx1, y0: by0, y1: by1, inc: false, lblock: 3, zbp: 0, passes: 0, segs: [] });
          P.cxmin = Math.min(P.cxmin, cx); P.cymin = Math.min(P.cymin, cy); P.cxmax = Math.max(P.cxmax, cx); P.cymax = Math.max(P.cymax, cy);
        }
        for (const P of B.prec.values()) {
          P.tw = P.cxmax - P.cxmin + 1; P.th = P.cymax - P.cymin + 1;
          P.incl = new TagTree(P.tw, P.th); P.zbp = new TagTree(P.tw, P.th);
        }
      }
      R.bands.push(B);
      bandIdx++;
    }
    res.push(R);
  }
  // paketler
  let pos = 0;
  const readPacket = (R, pk, layer) => {
    const br = new BitReader(data, pos, data.length);
    if (cod.scod & 2 && data[pos] === 0xff && data[pos + 1] === 0x91) { pos += 6; br.pos = pos; }
    const present = br.bit();
    const incl = [];
    if (present) {
      for (const B of R.bands) {
        const P = B.prec.get(pk);
        if (!P) continue;
        for (const cb of P.cbs) {
          const lx = cb.cx - P.cxmin, ly = cb.cy - P.cymin;
          let inc;
          if (!cb.inc) inc = P.incl.decode(br, lx, ly, layer + 1);
          else inc = br.bit() === 1;
          if (!inc) continue;
          if (!cb.inc) { cb.zbp = P.zbp.value(br, lx, ly); cb.inc = true; }
          let np = 1;
          if (br.bit()) { np = 2; if (br.bit()) { const v = br.bits(2); np = 3 + v; if (v === 3) { const v2 = br.bits(5); np = 6 + v2; if (v2 === 31) np = 37 + br.bits(7); } } }
          while (br.bit()) cb.lblock++;
          const len = br.bits(cb.lblock + Math.floor(Math.log2(np)));
          incl.push([cb, len, np]);
        }
      }
    }
    br.align();
    pos = br.pos;
    if (cod.scod & 4 && data[pos] === 0xff && data[pos + 1] === 0x92) pos += 2;
    for (const [cb, len, np] of incl) {
      if (pos + len > data.length) throw new Error('J2K: kod bloğu verisi taşıyor');
      cb.segs.push(data.subarray(pos, pos + len)); cb.passes += np; pos += len;
    }
  };
  const npre = (R) => R.npw * R.nph;
  // tek bileşen: LRCP = l,r,p · RLCP = r,l,p · RPCL = r,p,l
  if (prog === 0) { for (let l = 0; l < layers; l++) for (const R of res) for (let k = 0; k < npre(R); k++) readPacket(R, k, l); }
  else if (prog === 1) { for (const R of res) for (let l = 0; l < layers; l++) for (let k = 0; k < npre(R); k++) readPacket(R, k, l); }
  else for (const R of res) for (let k = 0; k < npre(R); k++) for (let l = 0; l < layers; l++) readPacket(R, k, l);
  // katman 1 çözme
  for (const R of res) for (const B of R.bands) {
    for (const P of B.prec.values()) for (const cb of P.cbs) {
      if (!cb.passes) continue;
      const tot = cb.segs.reduce((s, x) => s + x.length, 0);
      const buf = new Uint8Array(tot + 2);
      let o = 0; for (const s of cb.segs) { buf.set(s, o); o += s.length; }
      buf[tot] = 0xff; buf[tot + 1] = 0xff;
      const msb = B.mb - 1 - cb.zbp;
      decodeCodeblock(buf, cb.x1 - cb.x0, cb.y1 - cb.y0, B.bt, cb.passes, msb, cod.style, B.coef, B.w, cb.x0 - B.x0, cb.y0 - B.y0);
    }
  }
  // ters DWT
  let cur = res[0].bands[0].coef, cw = res[0].x1 - res[0].x0, ch = res[0].y1 - res[0].y0;
  const lift = lift53;
  for (let r = 1; r <= nl; r++) {
    const R = res[r], u0 = R.x0, u1 = R.x1, v0 = R.y0, v1 = R.y1, w = u1 - u0, h = v1 - v0;
    const a = new Float64Array(w * h);
    const [HL, LH, HH] = R.bands;
    const put = (src, sw, sx0, sy0, sx1, sy1, xo, yo) => {
      for (let y = sy0; y < sy1; y++) for (let x = sx0; x < sx1; x++) {
        const X = 2 * x + xo - u0, Y = 2 * y + yo - v0;
        a[Y * w + X] = src[(y - sy0) * sw + (x - sx0)];
      }
    };
    const P = res[r - 1];
    put(cur, cw, P.x0, P.y0, P.x1, P.y1, 0, 0);
    put(HL.coef, HL.w, HL.x0, HL.y0, HL.x1, HL.y1, 1, 0);
    put(LH.coef, LH.w, LH.x0, LH.y0, LH.x1, LH.y1, 0, 1);
    put(HH.coef, HH.w, HH.x0, HH.y0, HH.x1, HH.y1, 1, 1);
    if (w > 0) for (let y = 0; y < h; y++) lift(a, y * w, 1, w, u0);
    if (h > 0) for (let x = 0; x < w; x++) lift(a, x, w, h, v0);
    cur = a; cw = w; ch = h;
  }
  return cur;
}
