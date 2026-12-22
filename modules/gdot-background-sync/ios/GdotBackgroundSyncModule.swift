import ExpoModulesCore
import Foundation

/// FEAT-04 / D-01: iOS background sync Expo module delegating to GdotBackgroundSyncCoordinator
/// (launch-time BGTaskScheduler registration, Keychain-persisted wake credentials, SPKI TLS pinning,
/// P2-02 expiry reaping, and privacy-safe local notifications).
public final class GdotBackgroundSyncModule: Module {
  public static let backgroundTaskIdentifier = GdotBackgroundSyncCoordinator.backgroundTaskIdentifier

  public func definition() -> ModuleDefinition {
    Name("GdotBackgroundSync")

    Events("onBackgroundSyncWake")

    OnCreate {
      GdotBackgroundSyncCoordinator.shared.onWakeEvent = { [weak self] payload in
        self?.sendEvent("onBackgroundSyncWake", payload)
      }
    }

    OnDestroy {
      GdotBackgroundSyncCoordinator.shared.onWakeEvent = nil
    }

    Function("isSupported") { () -> Bool in
      if #available(iOS 13.0, *) {
        return true
      }
      return false
    }

    Function("getStatus") { () -> [String: Any] in
      return GdotBackgroundSyncCoordinator.shared.status()
    }

    Function("isIgnoringBatteryOptimizations") { () -> Bool in
      return !ProcessInfo.processInfo.isLowPowerModeEnabled
    }

    AsyncFunction("startService") { (hubUrl: String, accessToken: String, clientVersion: String) -> Bool in
      return GdotBackgroundSyncCoordinator.shared.start(
        hubUrl: hubUrl,
        accessToken: accessToken,
        clientVersion: clientVersion
      )
    }

    AsyncFunction("stopService") { () -> Bool in
      GdotBackgroundSyncCoordinator.shared.stop()
      return true
    }

    AsyncFunction("requestIgnoreBatteryOptimizations") { () -> Bool in
      return !ProcessInfo.processInfo.isLowPowerModeEnabled
    }

    AsyncFunction("cancelAllNotifications") { () -> Bool in
      GdotBackgroundSyncCoordinator.shared.cancelAllNotifications()
      return true
    }

    AsyncFunction("configureExpiryReaper") { (manifestPath: String) -> Bool in
      return GdotBackgroundSyncCoordinator.shared.configureExpiryReaper(manifestPath: manifestPath)
    }

    AsyncFunction("runExpiryReaperNow") { () -> [String: Any] in
      return GdotBackgroundSyncCoordinator.shared.runExpiryReaperNow()
    }

    AsyncFunction("showLocalNotification") { (title: String, body: String) -> Bool in
      GdotBackgroundSyncCoordinator.shared.showLocalNotification(title: title, body: body)
      return true
    }
  }
}
