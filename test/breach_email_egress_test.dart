import 'dart:io';

import 'package:cyberguard_ai/core/constants/app_constants.dart';
import 'package:cyberguard_ai/data/models/alert_model.dart';
import 'package:cyberguard_ai/data/models/breach_model.dart';
import 'package:cyberguard_ai/data/models/scan_result_model.dart';
import 'package:cyberguard_ai/data/models/score_entry_model.dart';
import 'package:cyberguard_ai/data/models/settings_model.dart';
import 'package:cyberguard_ai/data/repositories/breach_repository.dart';
import 'package:cyberguard_ai/data/services/hibp_service.dart';
import 'package:cyberguard_ai/data/services/offline_breach_db.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';

/// The email check used to send the address's SHA-1 prefix to the *password*
/// range API — a request that cannot answer anything about an account, made
/// only so a "sending prefix" step could be shown. It must make no such call.

class _SpyHibp extends HibpService {
  int rangeCalls = 0;
  int accountCalls = 0;

  @override
  Future<int> checkPassword(String password) async {
    rangeCalls++;
    return 0;
  }

  @override
  Future<List<BreachModel>> getBreachesForAccount(
      String email, String apiKey) async {
    accountCalls++;
    return [];
  }
}

late Directory _tmp;

void main() {
  setUpAll(() async {
    _tmp = await Directory.systemTemp.createTemp('cg_breach_');
    Hive.init(_tmp.path);
    Hive
      ..registerAdapter(ScanResultModelAdapter())
      ..registerAdapter(AlertModelAdapter())
      ..registerAdapter(ScoreEntryModelAdapter())
      ..registerAdapter(SettingsModelAdapter());
    await Hive.openBox<ScanResultModel>(AppConstants.scanResultsBox);
    await Hive.openBox<AlertModel>(AppConstants.alertsBox);
    await Hive.openBox<ScoreEntryModel>(AppConstants.scoreHistoryBox);
    await Hive.openBox<SettingsModel>(AppConstants.settingsBox);
    await Hive.openBox<String>(AppConstants.prefsBox);
  });

  tearDownAll(() async {
    await Hive.close();
    await _tmp.delete(recursive: true);
  });

  // An address the offline dataset does not match, so no notification fires.
  String cleanEmail() => List.generate(50, (i) => 'user$i@example.org')
      .firstWhere((e) => OfflineBreachDb.lookup(e).isEmpty);

  test('without an API key the email check makes no network call', () async {
    final spy = _SpyHibp();
    final result = await BreachRepository(spy).checkEmail(cleanEmail(), '');
    expect(spy.rangeCalls, 0);
    expect(spy.accountCalls, 0);
    expect(result.source, 'offline');
  });

  test('with a key only the account API is called', () async {
    final spy = _SpyHibp();
    final result =
        await BreachRepository(spy).checkEmail(cleanEmail(), 'key');
    expect(spy.rangeCalls, 0);
    expect(spy.accountCalls, 1);
    expect(result.breachCount, result.breaches.length);
  });
}
