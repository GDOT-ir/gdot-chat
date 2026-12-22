import Foundation
import Security

/// Installs SPKI TLS pinning globally for React Native HTTP (fetch/XHR), SocketRocket
/// WebSockets (SignalR), and NSURLProtocol-aware URLSession requests.
public enum GdotTlsPinningInstaller {
  private static let lock = NSLock()
  private static var installed = false

  public static func install() {
    lock.lock()
    defer { lock.unlock() }
    if installed {
      return
    }
    installed = true

    GdotTlsPinningObjCBridge.install(
      withProtocolClass: GdotPinnedURLProtocol.self,
      isHostPinned: { host, port in
        PinTable.shared.lookup(host: host, port: port) != nil
      },
      evaluateTrust: { serverTrust, host, port in
        PinnedURLSessionDelegate.evaluateTrust(serverTrust, host: host, port: port, pinTable: .shared)
      }
    )
  }

  @discardableResult
  public static func reloadReactNative(reason: String = "Server profile changed") -> Bool {
    return GdotTlsPinningObjCBridge.reloadReactNative(withReason: reason)
  }
}
