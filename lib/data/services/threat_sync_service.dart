import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../../core/platform/app_platform.dart';
import 'auth_service.dart';

/// Opt-in sync of SMS the guard flags to the user's CyberGuard web console.
///
/// The work happens natively (ThreatSync.kt / ThreatUploadWorker.kt) because
/// the SMS receiver often runs with no Flutter engine. Dart only supplies the
/// server address, owns the switch, and nudges a sync when the app comes back
/// to the foreground so decisions made on the web arrive promptly.
///
/// What leaves the phone: the flagged link, the on-device score and reasons,
/// a timestamp, and the sender — readable for business sender IDs, masked to
/// the last two digits for phone numbers. Never the message text.
class ThreatSyncService {
  static const _channel = MethodChannel('com.cyberguard.ai/device');

  /// Origin of the web console, e.g. https://console.example.com. Set at build
  /// time with --dart-define=CYBERGUARD_API_URL=...; empty hides the feature.
  static const apiUrl = String.fromEnvironment('CYBERGUARD_API_URL');

  static AppLifecycleListener? _lifecycle;

  /// Whether this build can sync at all: Android (the only SMS host), a
  /// configured server, and Firebase sign-in to authenticate with.
  static bool get isAvailable =>
      AppPlatform.canReadSms && apiUrl.isNotEmpty && AuthService.isConfigured;

  /// Call once after [AuthService.init]. Never throws.
  static Future<void> init() async {
    if (!AppPlatform.canReadSms) return;
    try {
      // Mirror even an empty value, so a build without a server clears one a
      // previous build left behind.
      await _channel.invokeMethod('configureThreatSync', {'apiUrl': apiUrl});
    } on PlatformException {
      return;
    } on MissingPluginException {
      return;
    }
    if (!isAvailable) return;
    _lifecycle ??= AppLifecycleListener(onResume: syncNow);
    await syncNow();
  }

  static Future<bool> isEnabled() async {
    if (!isAvailable) return false;
    try {
      return await _channel.invokeMethod<bool>('isThreatSyncEnabled') ?? false;
    } on PlatformException {
      return false;
    }
  }

  static Future<bool> setEnabled(bool enabled) async {
    if (!isAvailable || (enabled && !AuthService.isSignedIn)) return false;
    try {
      await _channel
          .invokeMethod('setThreatSyncEnabled', {'enabled': enabled});
      return enabled;
    } on PlatformException {
      return false;
    }
  }

  /// Upload anything queued and pull blocked senders / "not a threat"
  /// decisions. A no-op natively when sync is off.
  static Future<void> syncNow() async {
    if (!isAvailable || !AuthService.isSignedIn) return;
    try {
      await _channel.invokeMethod('syncThreatsNow');
    } on PlatformException {
      // Best effort; WorkManager retries on its own.
    }
  }
}
