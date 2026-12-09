import 'package:uuid/uuid.dart';
import '../../core/utils/hash_utils.dart';
import '../models/alert_model.dart';
import '../models/breach_model.dart';
import '../models/scan_result_model.dart';
import '../services/hibp_service.dart';
import '../services/hive_service.dart';
import '../services/notification_service.dart';

enum BreachCheckStep {
  idle,
  hashing,
  sendingPrefix,
  receivingData,
  comparing,
  fetchingDetails,
  complete,
  error,
}

class BreachRepository {
  static const _uuid = Uuid();
  final HibpService _hibp;

  BreachRepository(this._hibp);

  Future<BreachCheckResult> checkEmail(
    String email,
    String apiKey, {
    void Function(BreachCheckStep step)? onStep,
  }) async {
    if (!HashUtils.isValidEmail(email)) {
      throw Exception('Invalid email address');
    }

    final prefix = HashUtils.hibpPrefix(email);

    // An email can only be checked against HIBP's per-account endpoint,
    // which needs an API key. Without one there is no lookup to run, so the
    // result says "not checked" rather than inventing a verdict either way:
    // nothing is saved to history, the module score is left alone and no
    // alert is raised.
    if (apiKey.isEmpty) {
      onStep?.call(BreachCheckStep.complete);
      return BreachCheckResult(
        credential: email,
        credentialType: 'email',
        isBreached: false,
        breachCount: 0,
        breaches: const [],
        checkedAt: DateTime.now(),
        hashPrefix: prefix,
        source: 'offline',
      );
    }

    // Errors (bad key, rate limit, no network) propagate to the provider,
    // which shows them; a failed lookup must not read as a clean result.
    onStep?.call(BreachCheckStep.fetchingDetails);
    final breaches = await _hibp.getBreachesForAccount(email, apiKey);
    final isBreached = breaches.isNotEmpty;

    onStep?.call(BreachCheckStep.complete);

    // Save result
    final id = _uuid.v4();
    final scanResult = ScanResultModel(
      id: id,
      type: 'breach',
      input: prefix, // Store only hash prefix for privacy
      verdict: isBreached ? 'breached' : 'safe',
      confidence: 99, // HIBP is authoritative
      shapReasons: isBreached
          ? [
              'Found in ${breaches.length} data breach${breaches.length > 1 ? 'es' : ''}'
            ]
          : ['No breaches found in HIBP database'],
      timestamp: DateTime.now(),
    );
    await HiveService.saveScanResult(scanResult);

    // Breach is the one module where the answer is genuinely binary: the
    // credential is in a public dump or it is not. The tile still needs a
    // number, so the two states map to the ends of the scale rather than to
    // an invented gradient — 100 clean, 20 breached, which lands in the
    // critical band and drags the unified score accordingly.
    await HiveService.updateModuleScore('breach', isBreached ? 20 : 100);

    if (isBreached) {
      final alert = AlertModel(
        id: _uuid.v4(),
        type: 'critical',
        title: 'Data Breach Found',
        description:
            '${HashUtils.maskEmail(email)} found in ${breaches.length} breach${breaches.length > 1 ? 'es' : ''}',
        module: 'breach',
        timestamp: DateTime.now(),
      );
      await HiveService.saveAlert(alert);
      await NotificationService.showBreachFound(HashUtils.maskEmail(email));
    }

    return BreachCheckResult(
      credential: email,
      credentialType: 'email',
      isBreached: isBreached,
      breachCount: breaches.length,
      breaches: breaches,
      checkedAt: DateTime.now(),
      hashPrefix: prefix,
    );
  }

  Future<BreachCheckResult> checkPassword(
    String password, {
    void Function(BreachCheckStep step)? onStep,
  }) async {
    if (password.isEmpty) throw Exception('Password cannot be empty');

    onStep?.call(BreachCheckStep.hashing);
    final prefix = HashUtils.hibpPrefix(password);

    onStep?.call(BreachCheckStep.sendingPrefix);
    final count = await _hibp.checkPassword(password);

    onStep?.call(BreachCheckStep.complete);

    final id = _uuid.v4();
    await HiveService.saveScanResult(ScanResultModel(
      id: id,
      type: 'breach',
      input: prefix,
      verdict: count > 0 ? 'breached' : 'safe',
      confidence: 99,
      shapReasons: count > 0
          ? [
              'Password found $count time${count > 1 ? 's' : ''} in data breaches'
            ]
          : ['Password not found in known breaches'],
      timestamp: DateTime.now(),
    ));

    return BreachCheckResult(
      credential: '***password***',
      credentialType: 'password',
      isBreached: count > 0,
      breachCount: count,
      breaches: [],
      checkedAt: DateTime.now(),
      hashPrefix: prefix,
    );
  }

  List<ScanResultModel> getHistory() {
    return HiveService.getScanResults(type: 'breach');
  }
}
