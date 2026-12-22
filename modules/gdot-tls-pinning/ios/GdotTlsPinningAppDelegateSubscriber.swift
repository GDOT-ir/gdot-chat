import ExpoModulesCore
import UIKit

/// Ensures SPKI TLS pinning is wired into React Native networking and SocketRocket
/// WebSockets before the first JS request runs.
public final class GdotTlsPinningAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    GdotTlsPinningInstaller.install()
    return true
  }
}
