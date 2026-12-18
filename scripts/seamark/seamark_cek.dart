// RotaHava veri deposu kopyası: parça listesi scripts/seamark/parcalar.json'dan okunur (kara/deniz maskesi gerekmez).
// Kullanım (depo kökünden): dart run scripts/seamark/seamark_cek.dart <önbellek> [çıktı_klasörü]
// Haftalık çalıştırma: .github/workflows/seamark.yml
// Deniz işaretleri, tehlikeler ve seyir kısıtları (çevrimdışı araç; uygulamaya girmez).
//
// Kaynak: OpenStreetMap / OpenSeaMap "seamark:*" etiketleri, Overpass API üzerinden 2°×2° parçalar hâlinde.
// Lisans: ODbL 1.0 — © OpenStreetMap katkıda bulunanlar. Türetilmiş veritabanı ODbL ile sunulmalıdır.
//
// Çıktı:
//   assets/nav/isaretler.json.gz  — noktalar: kaya/batık/engel (derinlik varsa), kardinal, tekil tehlike,
//                                   yanal, özel amaçlı, emniyetli su işaretleri ve fenerler (yalnız gereken alanlar)
//   assets/nav/kisitlar.json.gz   — alanlar: kısıtlı saha (giriş yasak, demirleme yasak…), askerî saha,
//                                   trafik ayırım düzeni (ayırım bölgesi poligonu, şerit çizgisi + yönü)
//
// Nokta satırı: [tur, lat, lon, derinlik_m, kategori, ad, renk, fener, yapi]
//   İlk 6 alan rota kontrolünün (Hazard.parseList) okuduğu eski biçimdir; son 3 alan haritadaki işaret
//   katmanı içindir (lib/map/seamark_layer.dart) ve boşsa satırdan atılır.
//   renk: "red", "black;yellow"…; fener: "Fl(3) G 10s"; yapi: buoy|beacon|major|minor|vessel|float.
// Üst bilgi "veri_tarihi": önbellekteki en eski Overpass parçasının tarihi (verinin en eski olabileceği gün).
//
// Kullanım: dart run tool/seamark_cek.dart [önbellek_klasörü]
//   Önbellekte olan parçalar yeniden indirilmez (güncellemek için önbellek klasörünü boşaltın; Overpass'a
//   nazik olmak için parçalar arası bekleme var).
//
// Uzak güncelleme (uygulama haftada en çok bir kez indirir; olmazsa gömülü dosyayı kullanır):
//   1. dart run tool/seamark_cek.dart <yeni_önbellek>   → assets/nav/isaretler.json.gz yenilenir.
//   2. Bu dosyayı veri deposunda `seamark/isaretler.json.gz` olarak yayımlayın
//      (ör. https://<kullanıcı>.github.io/rotahava-veri/seamark/isaretler.json.gz).
//   3. Uygulama adresi: --dart-define=SEAMARK_URL=<tam adres>; verilmezse GRID_BASE_URL'nin kardeşi
//      `…/rotahava-veri/seamark/isaretler.json.gz` denenir. İkisi de yoksa yalnız gömülü veri kullanılır.
//   Uygulama yalnız "olusturma"/"veri_tarihi" gömülüden yeni olan dosyayı kullanır.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:archive/archive.dart';

const endpoints = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const pointTypes =
    'rock|wreck|obstruction|buoy_cardinal|beacon_cardinal|buoy_isolated_danger|beacon_isolated_danger|buoy_lateral|'
    'beacon_lateral|buoy_special_purpose|beacon_special_purpose|buoy_safe_water|beacon_safe_water|light_major|'
    'light_minor|light_vessel|light_float|light';
const areaTypes =
    'restricted_area|military_area|separation_zone|separation_lane|separation_roundabout|inshore_traffic_zone|'
    'precautionary_area';

String query(double s, double w, double n, double e) {
  final b = '($s,$w,$n,$e)';
  return '[out:json][timeout:150];('
      'node["seamark:type"~"^($pointTypes)\$"]$b;'
      'way["seamark:type"~"^(rock|wreck|obstruction)\$"]$b;'
      'way["seamark:type"~"^($areaTypes)\$"]$b;'
      'relation["seamark:type"~"^($areaTypes)\$"]$b;'
      ');out tags geom;';
}

/// Çıktı klasörü (2. argüman; varsayılan static/seamark).
var outDir = 'static/seamark';

Future<void> main(List<String> args) async {
  final cache = Directory(args.isNotEmpty ? args[0] : '${Directory.systemTemp.path}/seamark_cache')
    ..createSync(recursive: true);
  if (args.length > 1) outDir = args[1];
  final list = jsonDecode(File('scripts/seamark/parcalar.json').readAsStringSync()) as List;
  final chunks = <(int, int)>[for (final p in list) ((p as List)[0] as int, p[1] as int)];
  stdout.writeln('Parça: ${chunks.length}');
  final client = HttpClient()..connectionTimeout = const Duration(seconds: 30);
  final failed = <String>[];
  var i = 0;
  for (final (lat, lon) in chunks) {
    i++;
    final f = File('${cache.path}/sm_${lat}_$lon.json');
    if (f.existsSync()) continue;
    String? body;
    for (var attempt = 0; attempt < 8 && body == null; attempt++) {
      final ep = endpoints[attempt % endpoints.length];
      try {
        final req = await client.postUrl(Uri.parse(ep));
        req.headers.contentType = ContentType('application', 'x-www-form-urlencoded', charset: 'utf-8');
        req.headers.set('User-Agent', 'rotahava-data-tool');
        req.write('data=${Uri.encodeQueryComponent(query(lat.toDouble(), lon.toDouble(), lat + 2.0, lon + 2.0))}');
        final res = await req.close().timeout(const Duration(seconds: 200));
        final text = await res.transform(utf8.decoder).join().timeout(const Duration(seconds: 200));
        if (res.statusCode == 200 && text.trimLeft().startsWith('{')) {
          final j = jsonDecode(text) as Map<String, dynamic>;
          if (j['remark'] != null && '${j['remark']}'.contains('error')) throw StateError('${j['remark']}');
          body = text;
        } else {
          throw HttpException('HTTP ${res.statusCode}');
        }
      } catch (e) {
        stderr.writeln('  $lat,$lon deneme ${attempt + 1} ($ep): $e');
        await Future<void>.delayed(Duration(seconds: 4 + attempt * 4));
      }
    }
    if (body == null) {
      failed.add('$lat,$lon');
      continue;
    }
    f.writeAsStringSync(body);
    stdout.writeln('  $i/${chunks.length} $lat,$lon ${body.length} bayt');
    await Future<void>.delayed(const Duration(seconds: 2));
  }
  client.close();
  if (failed.isNotEmpty) {
    stderr.writeln('İNDİRİLEMEYEN PARÇA: ${failed.join(' ')}');
    exitCode = 2;
    return;
  }
  build(cache, chunks);
}

double r5(num v) => (v * 1e5).round() / 1e5;

double? meters(Object? v) {
  if (v == null) return null;
  final m = RegExp(r'-?\d+([.,]\d+)?').firstMatch('$v');
  return m == null ? null : double.tryParse(m[0]!.replaceAll(',', '.'));
}

const _lightColours = {'white': 'W', 'red': 'R', 'green': 'G', 'yellow': 'Y', 'blue': 'Bu', 'orange': 'Or', 'violet': 'Vi'};

/// Fener karakteri, harita kısaltmasıyla: "Fl(3) G 10s", "Q(9) 15s", "Oc WRG 5s". Sektörlü fenerlerde
/// (seamark:light:1:…) ilk sektörün karakteri/periyodu ve tüm sektörlerin renkleri. Fener yoksa null.
String? lightCharacter(Map<String, dynamic> tags) {
  String? tag(String p, String k) => tags['seamark:light$p:$k']?.toString().trim();
  var p = '';
  if (tag('', 'character') == null) {
    p = ':1';
    if (tag(p, 'character') == null) return null;
  }
  var ch = tag(p, 'character')!.replaceAll('_', ' ');
  if (ch.length > 12) return null; // bozuk/serbest metin
  final group = tag(p, 'group');
  if (group != null && group.isNotEmpty && !ch.contains('(')) ch = '$ch($group)';
  final colours = <String>[];
  for (final pre in p.isEmpty ? [''] : [for (var k = 1; k <= 12; k++) ':$k']) {
    for (final c in (tag(pre, 'colour') ?? '').split(';')) {
      final s = _lightColours[c.trim()];
      if (s != null && !colours.contains(s)) colours.add(s);
    }
  }
  // Harita sırası: W R G Y …
  colours.sort((a, b) => _lightColours.values.toList().indexOf(a).compareTo(_lightColours.values.toList().indexOf(b)));
  final per = meters(tag(p, 'period'));
  final parts = [ch, if (colours.isNotEmpty) colours.join(), if (per != null && per > 0) '${per == per.roundToDouble() ? per.round() : per}s'];
  return parts.join(' ');
}

/// Önbellekteki en eski parçanın tarihi (UTC, yyyy-mm-dd).
String oldestChunkDate(Directory cache, List<(int, int)> chunks) {
  DateTime? oldest;
  for (final (lat, lon) in chunks) {
    final m = File('${cache.path}/sm_${lat}_$lon.json').lastModifiedSync().toUtc();
    if (oldest == null || m.isBefore(oldest)) oldest = m;
  }
  return (oldest ?? DateTime.now().toUtc()).toIso8601String().substring(0, 10);
}

void build(Directory cache, List<(int, int)> chunks) {
  final seen = <String>{};
  final points = <List<Object?>>[];
  final areas = <Map<String, Object?>>[];
  final counts = <String, int>{};
  for (final (lat, lon) in chunks) {
    final j = jsonDecode(File('${cache.path}/sm_${lat}_$lon.json').readAsStringSync()) as Map<String, dynamic>;
    for (final e in (j['elements'] as List).cast<Map<String, dynamic>>()) {
      final key = '${e['type']}${e['id']}';
      if (!seen.add(key)) continue;
      final tags = (e['tags'] as Map?)?.cast<String, dynamic>() ?? const {};
      final st = '${tags['seamark:type']}';
      final name = (tags['seamark:name'] ?? tags['name'])?.toString();
      List<List<double>> geom(Object? g) => [
            for (final p in (g as List? ?? const []).cast<Map<String, dynamic>>())
              [r5(p['lat'] as num), r5(p['lon'] as num)],
          ];
      if (RegExp('^(rock|wreck|obstruction)\$').hasMatch(st) || st.startsWith('buoy_') || st.startsWith('beacon_') || st.startsWith('light')) {
        // Nokta (yollarda ilk noktanın yerine ağırlık merkezi).
        double la, lo;
        if (e['type'] == 'node') {
          la = (e['lat'] as num).toDouble();
          lo = (e['lon'] as num).toDouble();
        } else {
          final g = geom(e['geometry']);
          if (g.isEmpty) continue;
          la = g.map((p) => p[0]).reduce((a, b) => a + b) / g.length;
          lo = g.map((p) => p[1]).reduce((a, b) => a + b) / g.length;
        }
        final String t;
        String? cat;
        double? depth;
        if (st == 'rock' || st == 'wreck' || st == 'obstruction') {
          t = st;
          depth = meters(tags['seamark:$st:value_of_sounding'] ?? tags['seamark:$st:depth'] ?? tags['depth']);
          cat = (tags['seamark:$st:water_level'] ?? tags['seamark:$st:category'])?.toString();
        } else if (st.endsWith('_cardinal')) {
          t = 'cardinal';
          cat = (tags['seamark:$st:category'])?.toString();
        } else if (st.endsWith('_isolated_danger')) {
          t = 'isolated_danger';
        } else if (st.endsWith('_lateral')) {
          t = 'lateral';
          cat = (tags['seamark:$st:category'])?.toString();
        } else if (st.endsWith('_special_purpose')) {
          t = 'special';
        } else if (st.endsWith('_safe_water')) {
          t = 'safe_water';
        } else {
          t = 'light';
        }
        counts[t] = (counts[t] ?? 0) + 1;
        final yapi = st.startsWith('buoy_')
            ? 'buoy'
            : st.startsWith('beacon_')
                ? 'beacon'
                : switch (st) {
                    'light_major' => 'major',
                    'light_minor' => 'minor',
                    'light_vessel' => 'vessel',
                    'light_float' => 'float',
                    _ => null,
                  };
        final renk = (st.startsWith('buoy_') || st.startsWith('beacon_')) ? tags['seamark:$st:colour']?.toString() : null;
        final extra = <Object?>[renk, lightCharacter(tags), yapi];
        while (extra.isNotEmpty && extra.last == null) {
          extra.removeLast();
        }
        points.add([t, r5(la), r5(lo), depth, cat, name, ...extra]);
        continue;
      }
      // Alanlar.
      final rings = <List<List<double>>>[];
      if (e['type'] == 'way') {
        rings.add(geom(e['geometry']));
      } else {
        // Çoklu poligon: dış halkaları uç uca ekleyerek kapat.
        final parts = <List<List<double>>>[
          for (final m in (e['members'] as List? ?? const []).cast<Map<String, dynamic>>())
            if (m['type'] == 'way' && (m['role'] == 'outer' || m['role'] == '' || m['role'] == null)) geom(m['geometry']),
        ]..removeWhere((p) => p.length < 2);
        while (parts.isNotEmpty) {
          final ring = [...parts.removeAt(0)];
          var grew = true;
          while (grew && !(ring.first[0] == ring.last[0] && ring.first[1] == ring.last[1])) {
            grew = false;
            for (var k = 0; k < parts.length; k++) {
              final p = parts[k];
              if (p.first[0] == ring.last[0] && p.first[1] == ring.last[1]) {
                ring.addAll(p.skip(1));
              } else if (p.last[0] == ring.last[0] && p.last[1] == ring.last[1]) {
                ring.addAll(p.reversed.skip(1));
              } else {
                continue;
              }
              parts.removeAt(k);
              grew = true;
              break;
            }
          }
          rings.add(ring);
        }
      }
      for (final ring in rings) {
        if (ring.length < 2) continue;
        final closed = ring.length > 3 && ring.first[0] == ring.last[0] && ring.first[1] == ring.last[1];
        final String tur;
        if (st == 'separation_lane') {
          tur = 'tss_lane'; // açık çizgi: yolun yönü = trafik yönü
        } else if (!closed) {
          continue; // kapalı olmayan alan kullanılamaz
        } else {
          tur = switch (st) {
            'restricted_area' => 'restricted',
            'military_area' => 'military',
            'separation_zone' => 'tss_zone',
            'separation_roundabout' => 'tss_zone',
            'inshore_traffic_zone' => 'inshore',
            'precautionary_area' => 'precautionary',
            _ => st,
          };
        }
        counts[tur] = (counts[tur] ?? 0) + 1;
        areas.add({
          't': tur,
          if (tags['seamark:$st:restriction'] != null) 'r': '${tags['seamark:$st:restriction']}',
          if (tags['seamark:$st:category'] != null) 'c': '${tags['seamark:$st:category']}',
          'n': ?name,
          'id': key,
          'p': ring,
        });
      }
    }
  }
  final now = DateTime.now().toUtc().toIso8601String();
  const src = 'OpenStreetMap / OpenSeaMap seamark etiketleri (Overpass API)';
  const lic = 'ODbL 1.0';
  const atif = '© OpenStreetMap katkıda bulunanlar (© OpenStreetMap contributors), ODbL. https://www.openstreetmap.org/copyright';
  final pj = utf8.encode(jsonEncode({
    'kaynak': src,
    'lisans': lic,
    'atif': atif,
    'olusturma': now,
    'veri_tarihi': oldestChunkDate(cache, chunks),
    'alanlar': ['tur', 'lat', 'lon', 'derinlik_m', 'kategori', 'ad', 'renk', 'fener', 'yapi'],
    'noktalar': points,
  }));
  final aj = utf8.encode(jsonEncode({
    'kaynak': src,
    'lisans': lic,
    'atif': atif,
    'olusturma': now,
    'not': 't: restricted|military|tss_zone|tss_lane|inshore|precautionary; r: kısıt (no_entry, no_anchoring…); '
        'c: kategori; p: [lat, lon] halka (tss_lane için yönlü çizgi).',
    'alanlar': areas,
  }));
  final pg = GZipEncoder().encode(pj, level: 9), ag = GZipEncoder().encode(aj, level: 9);
  File('$outDir/isaretler.json.gz').writeAsBytesSync(pg);
  // Kısıt alanları değişmediyse dosyaya dokunulmaz (yalnız tarih farkı yeniden yazdırmaz).
  final kf = File('$outDir/kisitlar.json.gz');
  String strip(List<int> b) => utf8.decode(b).replaceFirst(RegExp('"olusturma":"[^"]*"'), '');
  final same = kf.existsSync() && strip(const GZipDecoder().decodeBytes(kf.readAsBytesSync())) == strip(aj);
  if (!same) kf.writeAsBytesSync(ag);
  if (same) stdout.writeln('kisitlar.json.gz değişmedi; yeniden yazılmadı.');
  stdout.writeln('Sayılar: $counts');
  stdout.writeln('isaretler.json.gz ${pg.length} bayt (ham ${pj.length}); kisitlar.json.gz ${ag.length} bayt (ham ${aj.length})');
}
