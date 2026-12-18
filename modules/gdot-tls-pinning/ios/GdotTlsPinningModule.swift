import ExpoModulesCore
import Foundation
import Security

public class GdotTlsPinningModule: Module {
  public func definition() -> ModuleDefinition {
    Name("GdotTlsPinning")

    Function("setPins") { (json: String) in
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

    Function("restartApp") {
      // iOS apps cannot self-relaunch; profile switch reloads JS context on next boot.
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

    let chain: [[String: Any]] = certs.enumerated().map { idx, cert in
      let summary = (SecCertificateCopySubjectSummary(cert) as String?) ?? ""
      return [
        "pin": PinTable.spkiPin(for: cert) ?? "",
        "subject": summary,
        "issuer": "",
        "isCa": idx > 0,
        "notAfter": 0,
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
