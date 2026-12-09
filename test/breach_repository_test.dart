import 'dart:io';

import 'package:cyberguard_ai/core/constants/app_constants.dart';
import 'package:cyberguard_ai/data/models/alert_model.dart';
import 'package:cyberguard_ai/data/models/breach_model.dart';
import 'package:cyberguard_ai/data/models/scan_result_model.dart';
import 'package:cyberguard_ai/data/models/settings_model.dart';
import 'package:cyberguard_ai/data/repositories/breach_repository.dart';
import 'package:cyberguard_ai/data/services/hibp_service.dart';
import 'package:cyberguard_ai/data/services/hive_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// The email check used to invent breaches from a hash of the address when
/// no HIBP key was set, and to swallow HIBP errors as "no breaches". These
/// tests pin the honest behaviour: no key means "not checked", a failed
/// lookup is an error, and only a real lookup produces a verdict.

class _FakeHibp extends HibpService {
  _FakeHibp({this.breaches = const [], this.error, this.passwordCount = 0});

  final List<BreachModel> breaches;
  final Exception? error;
  final int passwordCount;
  int accountCalls = 0;
  int passwordCalls = 0;

  @override
  Future<List<BreachModel>> getBreachesForAccount(
      String email, String apiKey) async {
    accountCalls++;
    if (error != null) throw error!;
    return breaches;
  }

  @override
  Future<int> checkPassword(String password) async {
    passwordCalls++;
    return passwordCount;
  }
}

const _linkedIn = BreachModel(
  name: 'LinkedIn',
  title: 'LinkedIn',
  domain: 'linkedin.com',
  breachDate: '2012-05-05',
  pwnCount: 164611595,
  dataClasses: ['Email addresses', 'Passwords'],
  description: 'LinkedIn breach',
);

late Directory _tmp;

void main() {
  setUpAll(() async {
    _tmp = await Directory.systemTemp.createTemp('cg_breach_');
    Hive.init(_tmp.path);
    Hive.registerAdapter(SettingsModelAdapter());
    Hive.registerAdapter(ScanResultModelAdapter());
    Hive.registerAdapter(AlertModelAdapter());
    await Hive.openBox<SettingsModel>(AppConstants.settingsBox);
    await Hive.openBox<ScanResultModel>(AppConstants.scanResultsBox);
    await Hive.openBox<AlertModel>(AppConstants.alertsBox);
  });

  tearDownAll(() async {
    await Hive.close();
    await _tmp.delete(recursive: true);
  });

  setUp(() async {
    await Hive.box<SettingsModel>(AppConstants.settingsBox).clear();
    await Hive.box<ScanResultModel>(AppConstants.scanResultsBox).clear();
    await Hive.box<AlertModel>(AppConstants.alertsBox).clear();
  });

  group('email check without an HIBP key', () {
    test('reports "not checked" and never contacts HIBP', () async {
      final hibp = _FakeHibp(breaches: const [_linkedIn]);
      // An address the old offline DB always flagged as breached.
      final r = await BreachRepository(hibp).checkEmail('pwned@yahoo.com', '');

      expect(r.source, 'offline');
      expect(r.isBreached, isFalse);
      expect(r.breaches, isEmpty);
      expect(hibp.accountCalls, 0);
      // The email must not be run through the password range API either.
      expect(hibp.passwordCalls, 0);
    });

    test('leaves history, score and alerts untouched', () async {
      final before = HiveService.getSettings().breachScore;
      await BreachRepository(_FakeHibp()).checkEmail('someone@gmail.com', '');

      expect(HiveService.getScanResults(type: 'breach'), isEmpty);
      expect(HiveService.getAlerts(), isEmpty);
      expect(HiveService.getSettings().breachScore, before);
    });
  });

  group('email check with an HIBP key', () {
    test('a failed lookup is an error, not a clean result', () async {
      final hibp = _FakeHibp(error: Exception('Invalid HIBP API key'));
      await expectLater(
        BreachRepository(hibp).checkEmail('someone@gmail.com', 'key'),
        throwsException,
      );
      expect(HiveService.getScanResults(type: 'breach'), isEmpty);
    });

    test('real breaches produce a verdict, score and alert', () async {
      final r = await BreachRepository(_FakeHibp(breaches: const [_linkedIn]))
          .checkEmail('someone@gmail.com', 'key');

      expect(r.source, 'hibp');
      expect(r.isBreached, isTrue);
      expect(r.breachCount, 1);
      expect(HiveService.getSettings().breachScore, 20);
      expect(HiveService.getAlerts(), hasLength(1));
      expect(HiveService.getScanResults(type: 'breach').single.verdict,
          'breached');
    });

    test('no breaches from a real lookup is a clean result', () async {
      final r = await BreachRepository(_FakeHibp())
          .checkEmail('someone@gmail.com', 'key');

      expect(r.source, 'hibp');
      expect(r.isBreached, isFalse);
      expect(HiveService.getSettings().breachScore, 100);
    });
  });

  test('password check reports the range-API count', () async {
    final r = await BreachRepository(_FakeHibp(passwordCount: 42))
        .checkPassword('hunter2');

    expect(r.credentialType, 'password');
    expect(r.isBreached, isTrue);
    expect(r.breachCount, 42);
  });

  group('HibpService account lookup', () {
    Future<List<BreachModel>> lookupWithStatus(int status) =>
        http.runWithClient(
          () => HibpService().getBreachesForAccount('someone@gmail.com', 'k'),
          () => MockClient((_) async => http.Response('', status)),
        );

    test('404 means no breaches', () async {
      expect(await lookupWithStatus(404), isEmpty);
    });

    test('an unexpected status throws instead of reading as clean', () async {
      await expectLater(lookupWithStatus(503), throwsException);
    });

    test('rate limiting is reported as such, not as a network error',
        () async {
      await expectLater(
        lookupWithStatus(429),
        throwsA(predicate((e) =>
            e.toString().contains('Rate limited') &&
            !e.toString().contains('Network error'))),
      );
    });
  });
}
