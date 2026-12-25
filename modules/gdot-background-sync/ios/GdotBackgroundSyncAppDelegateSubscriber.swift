import ExpoModulesCore
import UIKit

/// Registers the BGAppRefreshTask handler before didFinishLaunchingWithOptions returns
/// (required by Apple on real iOS hardware to avoid NSInternalInconsistencyException).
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
}
