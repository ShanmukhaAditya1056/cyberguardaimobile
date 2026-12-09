import 'dart:convert';
import 'dart:io';

import 'package:cyberguard_ai/data/models/scan_result_model.dart';
import 'package:cyberguard_ai/data/services/hive_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';

/// Existing installs hold plain Hive boxes. Opening one with a cipher does not
/// fail: Hive's crash recovery reads every frame as corrupt and truncates the
/// box. These pin the migration that prevents that silent wipe.

late Directory _tmp;
final _cipher = HiveAesCipher(List<int>.generate(32, (i) => i));
const _marker = 'phish-test-marker.example';

void main() {
  setUpAll(() async {
    _tmp = await Directory.systemTemp.createTemp('cg_hive_enc_');
    Hive.init(_tmp.path);
    Hive.registerAdapter(ScanResultModelAdapter());
  });

  tearDownAll(() async {
    await Hive.close();
    await _tmp.delete(recursive: true);
  });

  ScanResultModel scan(String id) => ScanResultModel(
        id: id,
        type: 'phishing',
        input: 'https://$_marker/login',
        verdict: 'phishing',
        confidence: 91,
        shapReasons: const ['Suspicious TLD'],
        timestamp: DateTime(2026, 1, 2),
      );

  test('a plain box keeps its data and is no longer plain text on disk',
      () async {
    final plain = await Hive.openBox<ScanResultModel>('cg_migrate');
    await plain.put('a', scan('a'));
    await plain.put('b', scan('b'));
    await plain.close();
    final file = File('${_tmp.path}/cg_migrate.hive');
    expect(latin1.decode(file.readAsBytesSync()), contains(_marker));

    await HiveService.encryptPlainBox('cg_migrate', _cipher);

    expect(latin1.decode(file.readAsBytesSync()), isNot(contains(_marker)));
    final enc = await Hive.openBox<ScanResultModel>('cg_migrate',
        encryptionCipher: _cipher);
    expect(enc.keys.toSet(), {'a', 'b'});
    expect(enc.get('a')!.input, 'https://$_marker/login');
    expect(enc.get('b')!.confidence, 91);
    await enc.close();
  });

  test('opening the plain box with a cipher would have lost it', () async {
    final plain = await Hive.openBox<String>('cg_naive');
    await plain.put('k', _marker);
    await plain.close();

    final naive =
        await Hive.openBox<String>('cg_naive', encryptionCipher: _cipher);
    expect(naive.get('k'), isNull);
    await naive.close();
  });

  test('a box that does not exist yet is left alone', () async {
    await HiveService.encryptPlainBox('cg_absent', _cipher);
    expect(await Hive.boxExists('cg_absent'), isFalse);
  });
}
