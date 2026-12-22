import Foundation
import Security

/// URLSessionDelegate and URLProtocol enforcing SPKI pinning for pinned hosts
/// without falling back to the OS trust store.
public final class PinnedURLSessionDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate {
  public let pinTable: PinTable

  public init(pinTable: PinTable = .shared) {
    self.pinTable = pinTable
  }

  /// Evaluates a server trust strictly against PinTable entries for (host, port).
  /// Callers should check `pinTable.lookup(host:port:) != nil` before calling if they
  /// want default OS evaluation for unpinned hosts; this returns false when a pinned host fails.
  public static func evaluateTrust(
    _ serverTrust: SecTrust,
    host: String,
    port: Int,
    pinTable: PinTable = .shared
  ) -> Bool {
    let normalizedPort = (port > 0 && port <= 65535) ? port : 443
    guard let entry = pinTable.lookup(host: host, port: normalizedPort) else {
      return false
    }

    let certs = (SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate]) ?? []
    let chainPins = certs.compactMap { PinTable.spkiPin(for: $0) }
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

    if entry.pins.isEmpty {
      pinTable.recordFailure(
        NativePinFailure(host: entry.host, port: entry.port, reason: "no_pins", chainPins: chainPins, at: nowMs)
      )
      return false
    }

    let accepted = Set(entry.pins)
    let matchedCerts: [SecCertificate]
    if entry.mode == "leaf" {
      if let leaf = certs.first, let pin = PinTable.spkiPin(for: leaf), accepted.contains(pin) {
        matchedCerts = [leaf]
      } else {
        pinTable.recordFailure(
          NativePinFailure(host: entry.host, port: entry.port, reason: "pin_mismatch", chainPins: chainPins, at: nowMs)
        )
        return false
      }
    } else {
      matchedCerts = certs.filter { cert in
        guard let pin = PinTable.spkiPin(for: cert) else { return false }
        return accepted.contains(pin)
      }
      if matchedCerts.isEmpty {
        pinTable.recordFailure(
          NativePinFailure(host: entry.host, port: entry.port, reason: "pin_mismatch", chainPins: chainPins, at: nowMs)
        )
        return false
      }
    }

    // Evaluate chain strictly against the matched pinned certificates ONLY (no system trust fallback).
    SecTrustSetAnchorCertificates(serverTrust, matchedCerts as CFArray)
    SecTrustSetAnchorCertificatesOnly(serverTrust, true)
    let policy = SecPolicyCreateSSL(true, host as CFString)
    SecTrustSetPolicies(serverTrust, policy)

    var cfError: CFError?
    if SecTrustEvaluateWithError(serverTrust, &cfError) {
      return true
    } else {
      pinTable.recordFailure(
        NativePinFailure(host: entry.host, port: entry.port, reason: "chain_invalid", chainPins: chainPins, at: nowMs)
      )
      return false
    }
  }

  /// Refuses cross-host or cleartext redirects originating from a pinned host.
  public static func isAllowedRedirect(
    from origUrl: URL?,
    to nextUrl: URL?,
    pinTable: PinTable = .shared
  ) -> Bool {
    guard let origUrl, let origHost = origUrl.host else {
      return true
    }
    let origPort = origUrl.port ?? (origUrl.scheme?.lowercased() == "https" ? 443 : 80)
    guard pinTable.lookup(host: origHost, port: origPort) != nil else {
      return true
    }
    guard let nextUrl,
          nextUrl.scheme?.lowercased() == "https",
          nextUrl.host?.lowercased() == origHost.lowercased(),
          (nextUrl.port ?? 443) == origPort else {
      return false
    }
    return true
  }

  public func urlSession(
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

    guard pinTable.lookup(host: host, port: port) != nil else {
      completionHandler(.performDefaultHandling, nil)
      return
    }

    if Self.evaluateTrust(serverTrust, host: host, port: port, pinTable: pinTable) {
      completionHandler(.useCredential, URLCredential(trust: serverTrust))
    } else {
      completionHandler(.cancelAuthenticationChallenge, nil)
    }
  }

  public func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    if Self.isAllowedRedirect(from: task.originalRequest?.url, to: request.url, pinTable: pinTable) {
      completionHandler(request)
    } else {
      completionHandler(nil)
    }
  }
}

/// Shared URLSession delegate proxy routing pinned auth challenges, redirect blocking,
/// and streaming data callbacks back to each active GdotPinnedURLProtocol instance.
private final class PinnedProtocolSessionProxy: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate {
  static let shared = PinnedProtocolSessionProxy()

  private let lock = NSLock()
  private var protocolsByTask: [Int: GdotPinnedURLProtocol] = [:]
  private var blockedRedirectTasks: Set<Int> = []
  private lazy var pinningDelegate = PinnedURLSessionDelegate(pinTable: .shared)

  lazy var session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = []
    config.httpCookieStorage = HTTPCookieStorage.shared
    config.httpCookieAcceptPolicy = .always
    config.httpShouldSetCookies = true
    return URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }()

  func startTask(request: URLRequest, for proto: GdotPinnedURLProtocol) -> URLSessionDataTask {
    let task = session.dataTask(with: request)
    lock.lock()
    protocolsByTask[task.taskIdentifier] = proto
    lock.unlock()
    task.resume()
    return task
  }

  func detach(taskIdentifier: Int) {
    lock.lock()
    protocolsByTask.removeValue(forKey: taskIdentifier)
    blockedRedirectTasks.remove(taskIdentifier)
    lock.unlock()
  }

  private func protocolFor(_ task: URLSessionTask) -> GdotPinnedURLProtocol? {
    lock.lock()
    defer { lock.unlock() }
    return protocolsByTask[task.taskIdentifier]
  }

  func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    pinningDelegate.urlSession(session, didReceive: challenge, completionHandler: completionHandler)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard let proto = protocolFor(task) else {
      completionHandler(nil)
      return
    }
    if PinnedURLSessionDelegate.isAllowedRedirect(from: task.originalRequest?.url, to: request.url, pinTable: .shared) {
      completionHandler(request)
      proto.client?.urlProtocol(proto, wasRedirectedTo: request, redirectResponse: response)
    } else {
      lock.lock()
      blockedRedirectTasks.insert(task.taskIdentifier)
      lock.unlock()
      completionHandler(nil)
    }
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let proto = protocolFor(dataTask) else {
      completionHandler(.cancel)
      return
    }
    proto.client?.urlProtocol(proto, didReceive: response, cacheStoragePolicy: .notAllowed)
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    if let proto = protocolFor(dataTask) { proto.client?.urlProtocol(proto, didLoad: data) }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lock.lock()
    let proto = protocolsByTask.removeValue(forKey: task.taskIdentifier)
    let wasBlockedRedirect = blockedRedirectTasks.remove(task.taskIdentifier) != nil
    lock.unlock()

    guard let proto else { return }
    if wasBlockedRedirect {
      proto.client?.urlProtocol(proto, didFailWithError: URLError(.appTransportSecurityRequiresSecureConnection))
    } else if let error {
      proto.client?.urlProtocol(proto, didFailWithError: error)
    } else {
      proto.client?.urlProtocolDidFinishLoading(proto)
    }
  }
}

/// URLProtocol intercepting pinned HTTPS requests (used via RCTSetCustomNSURLSessionConfigurationProvider
/// and URLProtocol.registerClass) so React Native fetch/XHR traffic enforces PinTable SPKI pins.
public final class GdotPinnedURLProtocol: URLProtocol {
  private static let handledKey = "com.gdotchat.tls.pinned.handled"

  private var activeTask: URLSessionDataTask?
  private let taskLock = NSLock()

  public override class func canInit(with request: URLRequest) -> Bool {
    if URLProtocol.property(forKey: handledKey, in: request) != nil {
      return false
    }
    guard let url = request.url,
          url.scheme?.lowercased() == "https",
          let host = url.host else {
      return false
    }
    let port = url.port ?? 443
    return PinTable.shared.lookup(host: host, port: port) != nil
  }

  public override class func canonicalRequest(for request: URLRequest) -> URLRequest {
    return request
  }

  public override func startLoading() {
    guard let mutableReq = (request as NSURLRequest).mutableCopy() as? NSMutableURLRequest else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    URLProtocol.setProperty(true, forKey: Self.handledKey, in: mutableReq)
    let task = PinnedProtocolSessionProxy.shared.startTask(request: mutableReq as URLRequest, for: self)
    taskLock.lock()
    activeTask = task
    taskLock.unlock()
  }

  public override func stopLoading() {
    taskLock.lock()
    let task = activeTask
    activeTask = nil
    taskLock.unlock()
    if let task {
      PinnedProtocolSessionProxy.shared.detach(taskIdentifier: task.taskIdentifier)
      task.cancel()
    }
  }
}
