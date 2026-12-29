# rotahava-veri

RotaHava uygulamasının harita ızgaraları (Akdeniz, Marmara, Karadeniz). Her gün bir kez GitHub Actions
Open-Meteo'dan rüzgâr, ani rüzgâr, sıcaklık, yağış (3 model) ile dalga, swell ve deniz suyu sıcaklığını çeker,
ikili RHG1 dosyalarına dönüştürür ve GitHub Pages'te ücretsiz yayınlar.

Yayın adresi: **https://ugurraydemir-ux.github.io/rotahava-veri/latest/**

| Dosya | İçerik |
|---|---|
| `latest/manifest.json` | Her model için run zamanı, üretim zamanı, ufuk, adım, boyut, sha256, atıf, biçim sürümü |
| `latest/ecmwf.bin` (+ `.gz`) | ECMWF IFS 9 km |
| `latest/{ecmwf,icon}_kiyi.bin` (+ `.gz`) | Aynı model, 0,1° kıyı ızgarası (Ege, İyon, Marmara, Türkiye'nin Akdeniz kıyıları); nokta listesi OSM deniz maskesinden (ODbL) |
| `latest/icon.bin` (+ `.gz`) | ICON-EU 7 km (DWD), ~5 gün |
| `latest/icon13.bin` (+ `.gz`) | ICON 13 km (DWD, küresel) |
| `latest/gfs.bin` (+ `.gz`) | GFS 0,25° (NOAA) |
| `latest/tekne_bakim.json` | Tekne bakım, çekek, kızak, vinç, tekne parkı, tekne yapım, malzeme ve tersane yerleri (OSM, haftalık) |
| `seamark/isaretler.json.gz` | Deniz işaretleri: kaya, batık, şamandıra, fener (OSM/OpenSeaMap, haftalık) |

Izgara: 0,5°, enlem 30–47,5, boylam −6–42 (36 × 97 = 3.492 nokta). Ufuk: bugünün 00Z'sinden 5 gün,
3 saatlik 40 adım. Model daha kısa veriyorsa (ICON-EU) dosya o adımda kesilir; `horizon_hours` ve `truncated`
manifestte yazar. Yağış: adımı biten 3 saatin ortalaması (mm/sa).

## Global (NOAA GFS)

Akdeniz dosyalarından bağımsız, tüm dünya için 1° ızgara: `latest/global/`
(**https://ugurraydemir-ux.github.io/rotahava-veri/latest/global/manifest.json**). Günlük iş akışında Akdeniz
adımından sonra çalışır (`node scripts/global_noaa.mjs --out dist/latest/global --prev <önceki yayın>`);
başarısız olursa önceki global yayın aynen kopyalanır, Akdeniz yayını hiç etkilenmez.

- **Kaynak:** NOAA/NCEP GFS 1° (`pgrb2.1p00`) ve GFS-Wave 0,25° (`global.0p25`), AWS Open Data
  (`noaa-gfs-bdp-pds`), anahtarsız. .idx dosyasından yalnız gereken mesajlar HTTP Range ile indirilir
  (~85 MB / çalıştırma, ~2 dk). En yeni **tamamlanmış** döngü (00/06/12/18Z; f117 varsa tamam) alınır, yoksa en
  çok 4 döngü geri gidilir. En çok 6 eşzamanlı istek, 3 deneme (üstel geri çekilme), istek zaman aşımı 60 sn.
- **Çözücü:** `scripts/grib2.mjs` (saf Node; şablon 3.0, 5.0/5.2/5.3, bit eşlem) ve `scripts/jpeg2000.mjs`
  (GFS-Wave şablon 5.40 = JPEG2000, kayıpsız 5/3). Bağımlılık yok.
- **Izgara:** enlem −78…80, boylam −180…179, 1° (159 × 360 = 57.240 nokta), satır 0 = −78 (k = satır·360 + sütun).
  40 adım × 3 sa (f000–f117), zamanlar unix saniye (döngü + f).
- **Alanlar** (RHG1 fv 2, ölçekler Akdeniz'le aynı): `ws` rüzgâr kn (×10) · `wd` rüzgârın geldiği yön ° ·
  `wg` ani rüzgâr kn (×10) · `ta` 2 m sıcaklık °C (×10) · `pr` yağış mm/sa (×10, adımı biten 3 saatin
  ortalaması; GFS'in 6 saatlik ortalamalarından ayrıştırılır; f000'da yok) — tüm noktalar.
  Deniz noktaları (`mask`): `wh` belirgin dalga yüksekliği m (×100) · `wd2` baskın dalga yönü ° · `wp` baskın
  dalga periyodu s (×10). Dalga 0,25°'den 1°'ye: nokta denizse aynı değer, değilse ±0,5° içindeki deniz
  noktalarının ortalaması (yön vektör ortalaması). **GFS-Wave Karadeniz ve Hazar'ı kapsamaz** (orada dalga yok).

| Dosya (`latest/global/`) | İçerik |
|---|---|
| `manifest.json` | run zamanı, üretim zamanı, ızgara, zamanlar, dosya şablonları, boyutlar, sha256, `status` (`yeni` / `önceki`) |
| `gfs_wind.bin` (+ `.gz`) | 40 adım, `ws wd wg` (uygulama) |
| `gfs_wave.bin` (+ `.gz`) | 40 adım, `wh wd2 wp` (deniz noktaları; GFS-Wave alınamazsa yok) |
| `adim/000.bin.gz` … `039.bin.gz` | Her adım tek dosya, tüm alanlar (site haritası) |
| `blok/{bi}_{bj}.bin.gz` | 10°×10° blok, 40 adım, tüm alanlar (nokta tahmini). `bi = floor((lat+78)/10)`, `bj = floor((lon+180)/10)`; 11×11 nokta, komşu bloklarla 1 nokta çakışır (son satır 9; `bj=35` boylam 170…180, 180 = −180) |

`.gz` dosyaları düz gzip'tir (Content-Encoding yok); tarayıcıda `DecompressionStream('gzip')` ile açılır.
Elle: `node scripts/global_noaa.mjs --out dist/latest/global [--steps 2]` ·
denetim: `node scripts/verify_global.mjs dist/latest/global` · testler (ağsız): `node --test test/global.test.mjs`.
Deneme kipinde (`points` dolu) yalnız 2 adım üretilir.

**Atıf:** `NOAA/NCEP GFS (kamu malı)`. NOAA verisi ABD kamu malıdır; atıf zorunlu değildir ama gösterilir.
NOAA'nın onayladığı izlenimi verilmemelidir.

## Lisans ve atıf

- **Kod:** MIT (bkz. `LICENSE`).
- **Veri:** Open-Meteo.com, **CC BY 4.0**. Kaynak modeller: ECMWF, DWD, NOAA, Météo-France.
  Uygulamada ve her yeniden yayında şu atıf gösterilmelidir:
  `Open-Meteo.com (CC BY 4.0) · ECMWF, DWD, NOAA, Météo-France`
- **Global ızgara (`latest/global/`):** NOAA/NCEP GFS ve GFS-Wave, **kamu malı**. Atıf: `NOAA/NCEP GFS (kamu malı)`.
- **Deniz işaretleri ve tekne bakım/çekek yerleri:** OpenStreetMap verisi, **ODbL 1.0**.
  Uygulamada şu atıf gösterilmelidir: `© OpenStreetMap katkıda bulunanlar (ODbL)`.
  Gönüllülerce toplanan veridir; eksik veya eski olabilir.

## Tekne bakım ve çekek yerleri (`latest/tekne_bakim.json`)

Her pazar "Deniz işaretleri (haftalık)" iş akışının ikinci işi (`tekne_bakim`) Overpass'tan çeker
(`node scripts/tekne_bakim.mjs`), sonuç `static/latest/tekne_bakim.json` olarak main'e işlenir ve günlük yayınla
Pages'e çıkar. Elle: Actions → "Deniz işaretleri (haftalık)" → Run workflow → `hangisi: tekne_bakim`.

- Bölge: deniz işaretleriyle aynı 2°×2° parçalar (`scripts/seamark/parcalar.json`). Parçalar karanın içini de
  kapsadığı için yalnızca bir deniz işaretine 20 km içindeki yerler tutulur.
- OSM etiketleri → `turler`: `waterway=boatyard` → cekek+bakim · `industrial=shipyard` → tersane ·
  `craft=boatbuilder` → tekne_yapim · `shop=boat` → malzeme · `amenity=boat_storage` → tekne_parki ·
  `leisure=slipway` → kizak · `seamark:small_craft_facility:category` boat_hoist → vinc, slipway → kizak,
  boatyard → cekek+bakim, chandler → malzeme · `service:boat:repair=yes` / `repair=boat` → bakim.
  Erişimi kapalı (`access=private/no`) kızak ve tekne parkları alınmaz.
- 100 m içindeki kopyalar birleşir (türler birleşir, ad korunur; farklı adlı iki yer ayrı kalır).
  Koordinatlar 5 ondalık. Alanlar (way/relation) merkez noktasıyla verilir.
- Yalnızca OSM'deki bilgi yazılır. **Telefon** yalnızca adı olan ve craft/shop/boatyard etiketli işletmelerde,
  **web** yalnızca adı olan yerlerde tutulur (kişisel numara riskine karşı).
- Denetim (`test/tekne_bakim.test.mjs`): şema, boş sonuç yok, önceki dosyaya göre %60'tan fazla düşüş yok;
  biri bozulursa dosya yazılmaz, önceki yayın kalır.

```json
{"surum":1,"uretim_zamani":"2026-12-19T10:00:00.000Z","kaynak":"© OpenStreetMap katkıda bulunanlar (ODbL)",
 "ogeler":[{"id":"osm:n123","ad":"Örnek Çekek","lat":36.85,"lon":28.27,"turler":["cekek","bakim"],
   "tel":null,"web":null,"osm_url":"https://www.openstreetmap.org/node/123"}]}
```

## Kota hesabı (ücretsiz Open-Meteo)

Ücretsiz sınır: günde 10.000, saatte 5.000, dakikada 600 çağrı; **her konum 1 çağrı** sayılır
(çok konumlu POST isteği de konum sayısı kadar).

| Kalem | Nokta | Çağrı |
|---|---|---|
| Tam ızgara | 3.492 | 3 model + marine = 3 × 3.492 + 1.555 = 12.031 → **sınırı aşar** |
| Deniz noktası (marine) | 1.555 | 1.555 |
| Atmosfer: deniz + 1 hücre kıyı bandı | 2.019 | 3 × 2.019 = 6.057 |
| **Toplam / çalıştırma** | | **7.612** (bütçe 9.800, sınır 10.000) |

- Nokta listesi `config/points.json`'dadır; mevcut ızgaranın kara/deniz maskesinden bir kez üretildi
  (`node scripts/make_points.mjs <akdeniz_grid.bin>`). Kara noktaları dosyada "veri yok" olarak durur.
- Sıra: marine → ECMWF → ICON-EU → GFS. İstek başına ≤ 250 konum; dakikada ≤ 550, saatte ≤ 4.800 çağrı (kayan pencere).
  Tam çalıştırma **~66–70 dakika** sürer (ilk saatte 4.800 çağrı, kalan ~2.800 saat dolunca). İş zaman aşımı 180 dk (GitHub sınırı 6 sa).
- Ağ hatası / 5xx: en çok 3 deneme, üstel geri çekilme (30 sn, 60 sn); istek zaman aşımı 180 sn. Gönderilen her istek
  (ağ hatası dahil) bütçeye sayılır; 429 yanıtı sayılmaz.
- 429 → dakika sınırında 65 sn, saat sınırında 10 dk bekler. Bütçe (9.800) yetmezse, Open-Meteo "Daily limit" derse
  ya da süre 165 dakikayı geçecekse yeni istek atılmaz: **biten modeller yayınlanır**, yetişmeyenler önceki yayından
  aynen kopyalanır. Manifestte her modelin `status` alanı: `yeni` (bu çalıştırma) · `önceki` (önceki yayından,
  `reason` ile) · `yok` (dosya yok; uygulama gömülü veriye döner). Hiç `yeni` model yoksa iş başarısız olur ve
  Pages'teki önceki yayın aynen kalır.
- Nokta sayısı ileride artar ve bütçe aşılırsa GFS gün aşırı çekilir (`GFS_ALTERNATE=auto`, tek günlerde atlanır,
  önceki yayındaki `gfs.bin` aynen kopyalanır, manifestte `status: "önceki"`).
- Not: GitHub Actions makineleri paylaşımlı IP kullanır; nadiren başka kullanıcılar yüzünden 429 alınabilir.
  Sık olursa aşağıdaki API anahtarı çözümdür.

## GitHub Pages'i açma (bir kez)

1. Depoda **Settings → Pages** sayfasını açın.
2. **Build and deployment → Source** kutusundan **GitHub Actions**'ı seçin (kaydetmek gerekmez).
3. **Actions** sekmesinde "Veri güncelle" iş akışı görünür. İlk yayını elle başlatın (aşağıda).
4. Kontrol: tarayıcıda `https://ugurraydemir-ux.github.io/rotahava-veri/latest/manifest.json` açılmalı.

## Elle çalıştırma

- **GitHub'da:** Actions → "Veri güncelle" → **Run workflow**. `points` boş bırakılırsa tam çalıştırma ve yayın;
  bir sayı (ör. 5) yazılırsa yalnız o kadar noktayla deneme yapılır, sonuç **yayınlanmaz**
  (iş özetinde `deneme-dist` olarak indirilebilir).
- **Yerelde** (Node 20+, `npm install` gerekmez):
  ```
  node scripts/build.mjs --points 5        # duman testi, ≤ 20 çağrı
  node scripts/verify.mjs dist/latest      # çıktıyı denetle
  node --test test/reader.test.mjs         # ağsız testler (sahte veri)
  node scripts/build.mjs                   # tam çalıştırma (~70 dk, ~7.600 çağrı)
  ```
  Ayarlar (ortam değişkeni): `DAILY_BUDGET` 9800 · `HOUR_CAP` 4800 · `MINUTE_CAP` 550 · `CHUNK` 250 · `RUN_DEADLINE_MIN` 165.

## API anahtarı (ücretli Standard plan) eklemek

Kod değişmez; anahtar varsa `customer-api.open-meteo.com` ve `&apikey=` kullanılır, kota beklemeleri kalkar.

1. Depoda **Settings → Secrets and variables → Actions** sayfasını açın.
2. **New repository secret** → Name: `OPEN_METEO_API_KEY`, Secret: anahtarınız → **Add secret**.
3. Sonraki çalıştırmada günlükte "API anahtarı (customer-api)" yazar.

Anahtar yalnız POST gövdesinde gider, günlüğe yazılmaz.

## 60 gün hareketsizlik

GitHub zamanlanmış işleri 6–10 saat geç başlatabilir. Bu yüzden "Veri güncelle" saat başı tetiklenir; `scripts/taze.mjs` son
06:00 UTC'den sonra üretilmiş veri yayındaysa işi atlar (indirme günde bir kez). Aynı gün 3 deneme başarısız olursa durur.

GitHub, 60 gün boyunca hiç hareket olmayan herkese açık depolarda zamanlanmış iş akışlarını kapatır. Önlemler:

- Her başarılı yayından sonra `manifest.json` **`veri-gunlugu`** dalına işlenir (depo hareketi + geçmiş kaydı).
- Ardından iş akışı API ile yeniden etkinleştirilir (zaten açıksa etkisizdir).
- Yine de kapanırsa: Actions → "Veri güncelle" → **Enable workflow**.

## Biçim (RHG1, `format_version` 2)

`"RHG1"` | uint32 başlık uzunluğu | başlık JSON | 2'ye hizalama | Int16 bloklar (değer = ham / scale, −32768 = yok).
Yerleşim eski demo dosyalarıyla aynıdır (eski uygulama sürümleri okur). Yeni başlık alanları: `pmask` (verisi
çekilen noktalar), `npts`, `stepHours`, `horizonHours`, `model.runInit`, `attribution`. Ayrıntı: `scripts/rhg1.mjs`.

Çıkış kodları: 0 tamam (kısmi olabilir) · 2 API hatası · 3 Open-Meteo günlük sınırı · 4 bütçe · 5 süre
(2–5 yalnız hiçbir model üretilemediğinde).

## Rüzgâr karnesi

Her gün 35 kıyı havalimanının ölçümü (METAR, NOAA/NWS Aviation Weather Center) ve iki Yunan deniz istasyonunun ölçümü (HCMR / EMODnet Physics, CC BY-SA) ile ECMWF, ICON-EU, ICON ve GFS tahminleri karşılaştırılır (`scripts/karne.mjs`, `karne.yml`). Sonuç `karne` dalındaki `KARNE.md` ve `karne.json` dosyalarındadır.
