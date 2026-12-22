import ExpoModulesCore
import Foundation
import Security

public class GdotTlsPinningModule: Module {
  public func definition() -> ModuleDefinition {
    Name("GdotTlsPinning")

    OnCreate {
      GdotTlsPinningInstaller.install()
    }

    Function("setPins") { (json: String) in
      GdotTlsPinningInstaller.install()
      try? PinTable.shared.setPinsJson(json)
    }

    Function("clearPins") {
      PinTable.shared.clear()
    }

    Function("pinnedHostCount") { () -> Int in
      PinTable.shared.count()
    }

    Function("lastFailure") { (host: String) -> String? in
      PinTable.shared.lastFailureJson(host: host)
    }

    AsyncFunction("probe") { (host: String, port: Int, promise: Promise) in
      let delegate = ProbeSessionDelegate(promise: promise)
      let config = URLSessionConfiguration.ephemeral
      config.timeoutIntervalForRequest = 10
      let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
      guard let url = URL(string: "https://\(host):\(port)/") else {
        promise.reject("ERR_PROBE", "Invalid host or port")
        return
      }
      let task = session.dataTask(with: url)
      task.resume()
    }

    Function("restartApp") { () -> Bool in
      return GdotTlsPinningInstaller.reloadReactNative(reason: "Server profile switched")
    }

    Function("platformStatus") { () -> String in
      // Marked unverified until tested on physical iPhone hardware.
      return "unverified"
    }
  }
}

private final class ProbeSessionDelegate: NSObject, URLSessionDelegate {
  private let promise: Promise
  private var settled = false

  init(promise: Promise) {
    self.promise = promise
  }

  func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    defer {
      completionHandler(.cancelAuthenticationChallenge, nil)
      session.invalidateAndCancel()
    }
    guard !settled else { return }
    settled = true

    guard let trust = challenge.protectionSpace.serverTrust,
          let certs = SecTrustCopyCertificateChain(trust) as? [SecCertificate] else {
      promise.reject("ERR_PROBE", "No certificate chain presented")
      return
    }

    let chain: [[String: Any]] = certs.map { cert in
      let meta = PinTable.certificateMetadata(for: cert)
      return [
        "pin": meta.pin,
        "subject": meta.subject,
        "issuer": meta.issuer,
        "isCa": meta.isCa,
        "notAfter": meta.notAfter,
      ]
    }
    if let data = try? JSONSerialization.data(withJSONObject: ["chain": chain]),
       let str = String(data: data, encoding: .utf8) {
      promise.resolve(str)
    } else {
      promise.reject("ERR_PROBE", "Failed to serialize probe chain")
    }
  }
}
