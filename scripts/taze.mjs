// Günlük veri bekçisi: "Veri güncelle" işi saat başı tetiklenir, bu betik verinin yenilenmesi gerekip gerekmediğine bakar.
// GitHub zamanlanmış işleri 6–10 saat geç başlatabildiği için tek saat yerine saatlik kontrol yapılır.
// Kural: son 06:00 UTC'den (ECMWF 00Z hazır) sonra üretilmiş veri yayındaysa iş atlanır.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const HAZIR_SAAT = 6; // UTC
export const EN_COK_HATA = 3; // aynı veri günü içinde en çok başarısız deneme (kota ve e-posta sınırı)

/** Şu andan önceki en son 06:00 UTC. */
export function esik(simdi) {
  const t = new Date(simdi);
  t.setUTCHours(HAZIR_SAAT, 0, 0, 0);
  if (t > simdi) t.setUTCDate(t.getUTCDate() - 1);
  return t;
}

/** uretim: yayındaki manifestin generated_at değeri (okunamadıysa null). */
export function karar({ simdi, uretim, hata = 0, elle = false }) {
  if (elle) return { gerek: true, neden: 'elle başlatıldı' };
  const u = uretim ? new Date(uretim) : null;
  if (u && !Number.isNaN(+u) && u >= esik(simdi)) return { gerek: false, neden: `veri güncel (${uretim})` };
  if (hata >= EN_COK_HATA) return { gerek: false, neden: `bugün ${hata} deneme başarısız oldu; yarın yeniden denenecek` };
  return { gerek: true, neden: u ? `veri eski (${uretim})` : 'yayındaki manifest okunamadı' };
}

async function manifestTarihi(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${url}?t=${Date.now()}`, { signal: AbortSignal.timeout(20000) });
      if (r.ok) return (await r.json()).generated_at ?? null;
    } catch {}
    await new Promise((s) => setTimeout(s, 3000));
  }
  return null;
}

/** Son eşikten beri başarısız olan güncelleme sayısı. Sorgu yapılamazsa hata verir: sınırsız deneme olmasın. */
async function hataSayisi(env, bas) {
  const u = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/update.yml/runs` +
    `?status=failure&per_page=1&created=${encodeURIComponent('>=' + bas.toISOString().slice(0, 19) + 'Z')}`;
  const r = await fetch(u, {
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`GitHub API ${r.status}`);
  return (await r.json()).total_count;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const env = process.env;
  const simdi = new Date();
  const elle = env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.OTOMATIK !== 'true';
  const uretim = elle ? null : await manifestTarihi(env.MANIFEST_URL);
  const hata = elle || !env.GH_TOKEN ? 0 : await hataSayisi(env, esik(simdi));
  const k = karar({ simdi, uretim, hata, elle });
  console.log(`${k.gerek ? 'Güncellenecek' : 'Atlandı'}: ${k.neden}`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `gerek=${k.gerek}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${k.gerek ? 'Güncellenecek' : 'Atlandı'}: ${k.neden}\n`);
}
