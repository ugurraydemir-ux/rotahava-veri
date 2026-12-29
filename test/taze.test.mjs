import test from 'node:test';
import assert from 'node:assert/strict';
import { esik, karar } from '../scripts/taze.mjs';

const t = (s) => new Date(s);

test('eşik: son 06:00 UTC', () => {
  assert.equal(esik(t('2026-12-29T15:00:00Z')).toISOString(), '2026-12-29T06:00:00.000Z');
  assert.equal(esik(t('2026-12-29T06:00:00Z')).toISOString(), '2026-12-29T06:00:00.000Z');
  assert.equal(esik(t('2027-01-01T03:00:00Z')).toISOString(), '2026-12-31T06:00:00.000Z');
});

test('dünkü veri 06:00 sonrası yenilenir, bugünkü yenilenmez', () => {
  const dun = '2026-12-28T18:24:47.838Z';
  assert.equal(karar({ simdi: t('2026-12-29T05:59:00Z'), uretim: dun }).gerek, false);
  assert.equal(karar({ simdi: t('2026-12-29T06:23:00Z'), uretim: dun }).gerek, true);
  assert.equal(karar({ simdi: t('2026-12-29T07:23:00Z'), uretim: '2026-12-29T06:25:00Z' }).gerek, false);
});

test('gün boyunca saatlik tetiklemede yalnız bir güncelleme olur', () => {
  let uretim = '2026-12-28T06:30:00Z';
  let n = 0;
  for (let h = 0; h < 24; h++) {
    const simdi = t(Date.UTC(2026, 11, 29, h, 23));
    if (karar({ simdi, uretim }).gerek) {
      n++;
      uretim = simdi.toISOString();
    }
  }
  assert.equal(n, 1);
});

test('başarısız denemeler 3 ile sınırlı, elle başlatma her zaman çalışır', () => {
  const simdi = t('2026-12-29T12:00:00Z');
  assert.equal(karar({ simdi, uretim: null, hata: 2 }).gerek, true);
  assert.equal(karar({ simdi, uretim: 'bozuk', hata: 0 }).gerek, true);
  assert.equal(karar({ simdi, uretim: null, hata: 3 }).gerek, false);
  assert.equal(karar({ simdi, uretim: simdi.toISOString(), hata: 9, elle: true }).gerek, true);
});
