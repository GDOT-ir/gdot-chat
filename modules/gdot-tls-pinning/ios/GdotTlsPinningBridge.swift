import Foundation
import Security

/// Objective-C discoverable bridge used by sibling native modules (e.g. GdotBackgroundSync)
/// via NSClassFromString("GdotTlsPinningBridge") without creating a hard Pod dependency.
@objc(GdotTlsPinningBridge)
public final class GdotTlsPinningBridge: NSObject {
  @objc public static func makePinnedSession(configuration: URLSessionConfiguration) -> URLSession {
    let delegate = PinnedURLSessionDelegate(pinTable: .shared)
    return URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
  }

  @objc public static func isHostPinned(_ host: String, port: Int) -> Bool {
    return PinTable.shared.lookup(host: host, port: port) != nil
  }

  @objc public static func evaluateServerTrust(_ serverTrust: SecTrust, host: String, port: Int) -> Bool {
    return PinnedURLSessionDelegate.evaluateTrust(serverTrust, host: host, port: port, pinTable: .shared)
  }
}
