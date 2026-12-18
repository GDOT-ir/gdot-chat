import Foundation
import Security

/// URLSessionDelegate enforcing SPKI pinning for pinned hosts without falling back to the OS trust store.
/// NOTE: Built and wired cleanly, but unverified on physical iOS hardware (no iPhone available).
final class PinnedURLSessionDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate {
  private let pinTable: PinTable

  init(pinTable: PinTable = .shared) {
    self.pinTable = pinTable
  }

  func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
          let serverTrust = challenge.protectionSpace.serverTrust else {
      completionHandler(.performDefaultHandling, nil)
      return
    }

    let host = challenge.protectionSpace.host
    let port = challenge.protectionSpace.port > 0 ? challenge.protectionSpace.port : 443

    guard let entry = pinTable.lookup(host: host, port: port) else {
      completionHandler(.performDefaultHandling, nil)
      return
    }

    let certs = (SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate]) ?? []
    let chainPins = certs.compactMap { PinTable.spkiPin(for: $0) }
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

    if entry.pins.isEmpty {
      pinTable.recordFailure(NativePinFailure(host: entry.host, port: entry.port, reason: "no_pins", chainPins: chainPins, at: nowMs))
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }

    let accepted = Set(entry.pins)
    let matchedCerts: [SecCertificate]
    if entry.mode == "leaf" {
      if let leaf = certs.first, let pin = PinTable.spkiPin(for: leaf), accepted.contains(pin) {
        matchedCerts = [leaf]
      } else {
        pinTable.recordFailure(NativePinFailure(host: entry.host, port: entry.port, reason: "pin_mismatch", chainPins: chainPins, at: nowMs))
        completionHandler(.cancelAuthenticationChallenge, nil)
        return
      }
    } else {
      matchedCerts = certs.filter { cert in
        guard let pin = PinTable.spkiPin(for: cert) else { return false }
        return accepted.contains(pin)
      }
      if matchedCerts.isEmpty {
        pinTable.recordFailure(NativePinFailure(host: entry.host, port: entry.port, reason: "pin_mismatch", chainPins: chainPins, at: nowMs))
        completionHandler(.cancelAuthenticationChallenge, nil)
        return
      }
    }

    // Evaluate chain strictly against the matched pinned certificates ONLY (no system trust fallback).
    SecTrustSetAnchorCertificates(serverTrust, matchedCerts as CFArray)
    SecTrustSetAnchorCertificatesOnly(serverTrust, true)
    let policy = SecPolicyCreateSSL(true, host as CFString)
    SecTrustSetPolicies(serverTrust, policy)

    var cfError: CFError?
    if SecTrustEvaluateWithError(serverTrust, &cfError) {
      completionHandler(.useCredential, URLCredential(trust: serverTrust))
    } else {
      pinTable.recordFailure(NativePinFailure(host: entry.host, port: entry.port, reason: "chain_invalid", chainPins: chainPins, at: nowMs))
      completionHandler(.cancelAuthenticationChallenge, nil)
    }
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard let origUrl = task.originalRequest?.url,
          let origHost = origUrl.host else {
      completionHandler(request)
      return
    }
    let origPort = origUrl.port ?? (origUrl.scheme?.lowercased() == "https" ? 443 : 80)
    if pinTable.lookup(host: origHost, port: origPort) != nil {
      guard let nextUrl = request.url,
            nextUrl.scheme?.lowercased() == "https",
            nextUrl.host?.lowercased() == origHost.lowercased(),
            (nextUrl.port ?? 443) == origPort else {
        completionHandler(nil) // Refuse cross-host or cleartext redirect from pinned host
        return
      }
    }
    completionHandler(request)
  }
}
