import 'dart:io';

import 'package:cyberguard_ai/data/services/threat_sync_service.dart';
import 'package:flutter_test/flutter_test.dart';

/// The upload itself is native (ThreatSync.kt) and unit-tested in
/// android/app/src/test. These pin the Dart side's gating and the one
/// property that matters most: the message text has no path to the network.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('a build without CYBERGUARD_API_URL offers no sync', () async {
    expect(ThreatSyncService.apiUrl, isEmpty);
    expect(ThreatSyncService.isAvailable, isFalse);
    expect(await ThreatSyncService.isEnabled(), isFalse);
    expect(await ThreatSyncService.setEnabled(true), isFalse);
  });

  test('the SMS body is never handed to the sync queue', () {
    final guard =
        File('android/app/src/main/kotlin/com/cyberguard/ai/SmsGuard.kt')
            .readAsStringSync();
    final call = RegExp(r'ThreatSync\.enqueue\(([^)]*)\)').firstMatch(guard);
    expect(call, isNotNull, reason: 'SmsGuard should queue flagged threats');
    expect(call!.group(1), isNot(contains('body')));

    final sync =
        File('android/app/src/main/kotlin/com/cyberguard/ai/ThreatSync.kt')
            .readAsStringSync();
    final queued = RegExp(r'data class QueuedThreat\(([\s\S]*?)\n\)')
        .firstMatch(sync)!
        .group(1)!;
    expect(queued.toLowerCase(), isNot(contains('body')));
    expect(queued.toLowerCase(), isNot(contains('text')));
  });
}
