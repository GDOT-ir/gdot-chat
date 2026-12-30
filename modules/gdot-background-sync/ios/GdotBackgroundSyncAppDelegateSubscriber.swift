import ExpoModulesCore
import UIKit

/// Registers the BGAppRefreshTask handler before didFinishLaunchingWithOptions returns
/// (required by Apple on real iOS hardware to avoid NSInternalInconsistencyException),
/// and catches up on any expired-media reaping deferred while files were locked under
/// NSFileProtectionComplete as soon as protected data becomes available.
public final class GdotBackgroundSyncAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    if #available(iOS 13.0, *) {
      GdotBackgroundSyncCoordinator.shared.registerAtLaunch()
    }
    GdotBackgroundSyncCoordinator.shared.installNotificationDelegateIfNeeded()
    return true
  }

  public func applicationProtectedDataDidBecomeAvailable(_ application: UIApplication) {
    _ = GdotBackgroundSyncCoordinator.shared.runExpiryReaperNow()
  }
}
