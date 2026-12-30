import BackgroundTasks
import Foundation
import Security
import UIKit
import UserNotifications

/// Coordinates launch-time BGTaskScheduler registration, Keychain-persisted wake credentials,
/// SPKI-pinned /v1/messages/pending checks, P2-02 expiry reaping, and privacy-safe local alerts.
public final class GdotBackgroundSyncCoordinator {
  public static let shared = GdotBackgroundSyncCoordinator()
  public static let backgroundTaskIdentifier = "com.gdotchat.app.background-sync"
  public static let pendingNotificationIdentifier = "gdot.bg.pending"
  public static let notificationTokenUserInfoKey = "gdot_notification_token"

  private static let earliestBeginIntervalSeconds: TimeInterval = 15 * 60
  private static let expiryManifestDefaultsKey = "gdot.expiry_reaper.manifest_path"
  private static let keychainService = "com.gdotchat.background-sync"
  private static let keychainAccount = "wake_credentials"

  private struct WakeCredentials: Codable {
    let apiBaseUrl: String
    let accessToken: String
    let clientVersion: String
  }

  private let lock = NSLock()
  private var isRegisteredWithScheduler = false
  private var isRunning = false
  private var isConnected = false
  private var reconnectAttempts = 0
  private var apiBaseUrl: String?
  private var accessToken: String?
  private var clientVersion: String = "0.4.0"

  private var pendingNotificationToken: String?
  private var notificationDelegateProxy: GdotNotificationDelegateProxy?

  public var onWakeEvent: (([String: Any]) -> Void)?
  public var onNotificationTapEvent: (([String: Any]) -> Void)?

  private init() {}

  public static func sanitizeNotificationToken(_ raw: String?) -> String? {
    guard let raw = raw, !raw.isEmpty, raw.count >= 16, raw.count <= 64 else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed == raw else { return nil }
    for scalar in raw.unicodeScalars {
      let ok = (scalar.value >= 0x41 && scalar.value <= 0x5a)
        || (scalar.value >= 0x61 && scalar.value <= 0x7a)
        || (scalar.value >= 0x30 && scalar.value <= 0x39)
        || scalar.value == 0x2d
        || scalar.value == 0x5f
      if !ok { return nil }
    }
    return raw
  }

  public func installNotificationDelegateIfNeeded() {
    let center = UNUserNotificationCenter.current()
    lock.lock()
    defer { lock.unlock() }
    if let current = center.delegate, current is GdotNotificationDelegateProxy {
      return
    }
    let proxy = GdotNotificationDelegateProxy(forwardingTo: center.delegate)
    self.notificationDelegateProxy = proxy
    center.delegate = proxy
  }

  public func handleNotificationTap(userInfo: [AnyHashable: Any]) {
    guard let raw = userInfo[Self.notificationTokenUserInfoKey] as? String,
          let clean = Self.sanitizeNotificationToken(raw) else {
      return
    }
    lock.lock()
    pendingNotificationToken = clean
    let listener = onNotificationTapEvent
    lock.unlock()
    listener?(["token": clean])
  }

  public func consumeLaunchNotificationToken() -> String? {
    lock.lock()
    let token = pendingNotificationToken
    pendingNotificationToken = nil
    lock.unlock()
    return token
  }

  // MARK: - Registration & Scheduling

  /// Must be called from AppDelegate didFinishLaunchingWithOptions (before launch completes).
  /// Idempotent: subsequent calls are safe no-ops.
  @available(iOS 13.0, *)
  public func registerAtLaunch() {
    lock.lock()
    if isRegisteredWithScheduler {
      lock.unlock()
      return
    }
    isRegisteredWithScheduler = true
    lock.unlock()

    _ = BGTaskScheduler.shared.register(
      forTaskWithIdentifier: Self.backgroundTaskIdentifier,
      using: nil
    ) { [weak self] task in
      guard let refreshTask = task as? BGAppRefreshTask else {
        task.setTaskCompleted(success: false)
        return
      }
      self?.handleAppRefresh(task: refreshTask)
    }
  }

  @available(iOS 13.0, *)
  public func scheduleNextAppRefresh() {
    let request = BGAppRefreshTaskRequest(identifier: Self.backgroundTaskIdentifier)
    request.earliestBeginDate = Date(timeIntervalSinceNow: Self.earliestBeginIntervalSeconds)
    do {
      try BGTaskScheduler.shared.submit(request)
    } catch {
      // Expected on iOS Simulator or when Background App Refresh is disabled; do not crash.
    }
  }

  // MARK: - Lifecycle

  public func start(hubUrl: String, accessToken: String, clientVersion: String) -> Bool {
    let trimmedHub = hubUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedToken = accessToken.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedHub.isEmpty, !trimmedToken.isEmpty,
          let derivedBaseUrl = Self.deriveApiBaseUrl(fromHubUrl: trimmedHub) else {
      return false
    }
    let resolvedVersion = clientVersion.isEmpty ? "0.4.0" : clientVersion

    lock.lock()
    self.apiBaseUrl = derivedBaseUrl
    self.accessToken = trimmedToken
    self.clientVersion = resolvedVersion
    self.isRunning = true
    lock.unlock()

    saveWakeCredentials(WakeCredentials(apiBaseUrl: derivedBaseUrl, accessToken: trimmedToken, clientVersion: resolvedVersion))

    if #available(iOS 13.0, *) {
      registerAtLaunch()
      scheduleNextAppRefresh()
      return true
    }
    return false
  }

  public func stop() {
    lock.lock()
    self.isRunning = false
    self.isConnected = false
    self.accessToken = nil
    self.apiBaseUrl = nil
    self.reconnectAttempts = 0
    lock.unlock()

    clearWakeCredentials()

    if #available(iOS 13.0, *) {
      BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.backgroundTaskIdentifier)
    }
  }

  public func status() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    return [
      "running": isRunning,
      "connected": isConnected,
      "reconnectAttempts": reconnectAttempts,
    ]
  }

  public func configureExpiryReaper(manifestPath: String) -> Bool {
    let trimmed = manifestPath.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    UserDefaults.standard.set(trimmed, forKey: Self.expiryManifestDefaultsKey)
    if #available(iOS 13.0, *) {
      registerAtLaunch()
      scheduleNextAppRefresh()
    }
    return true
  }

  public func runExpiryReaperNow() -> [String: Any] {
    return Self.reapConfiguredManifest()
  }

  public func cancelAllNotifications() {
    let center = UNUserNotificationCenter.current()
    center.removeAllDeliveredNotifications()
    center.removeAllPendingNotificationRequests()
  }

  public static func sanitizeNotificationTag(_ raw: String?) -> String? {
    guard let raw = raw, !raw.isEmpty, raw.count <= 64 else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed == raw else { return nil }
    for scalar in raw.unicodeScalars {
      let ok = (scalar.value >= 0x41 && scalar.value <= 0x5a)
        || (scalar.value >= 0x61 && scalar.value <= 0x7a)
        || (scalar.value >= 0x30 && scalar.value <= 0x39)
        || scalar.value == 0x2d
        || scalar.value == 0x5f
      if !ok { return nil }
    }
    return raw
  }

  public static func coalescedNotificationIdentifier(forTag tag: String) -> String {
    return "gdot.msg.\(tag)"
  }

  public func showLocalNotification(
    title: String,
    body: String,
    identifier: String? = nil,
    token: String? = nil
  ) {
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    content.sound = .default
    if let clean = Self.sanitizeNotificationToken(token) {
      content.userInfo = [Self.notificationTokenUserInfoKey: clean]
    }
    let request = UNNotificationRequest(
      identifier: identifier ?? "gdot.security.alert.\(UUID().uuidString)",
      content: content,
      trigger: nil
    )
    UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
  }

  public func showCoalescedLocalNotification(
    title: String,
    body: String,
    tag: String,
    token: String? = nil,
    replaceGenericPending: Bool = false
  ) -> Bool {
    guard let cleanTag = Self.sanitizeNotificationTag(tag) else { return false }
    showLocalNotification(
      title: title,
      body: body,
      identifier: Self.coalescedNotificationIdentifier(forTag: cleanTag),
      token: token
    )
    if replaceGenericPending {
      cancelGenericPendingNotification()
    }
    return true
  }

  public func cancelLocalNotification(tag: String) -> Bool {
    guard let cleanTag = Self.sanitizeNotificationTag(tag) else { return false }
    let identifier = Self.coalescedNotificationIdentifier(forTag: cleanTag)
    let center = UNUserNotificationCenter.current()
    center.removeDeliveredNotifications(withIdentifiers: [identifier])
    center.removePendingNotificationRequests(withIdentifiers: [identifier])
    return true
  }

  public func cancelGenericPendingNotification() {
    let center = UNUserNotificationCenter.current()
    center.removeDeliveredNotifications(withIdentifiers: [Self.pendingNotificationIdentifier])
    center.removePendingNotificationRequests(withIdentifiers: [Self.pendingNotificationIdentifier])
  }

  // MARK: - Keychain Persistence (AfterFirstUnlockThisDeviceOnly, non-synchronizable)

  private func saveWakeCredentials(_ creds: WakeCredentials) {
    guard var data = try? JSONEncoder().encode(creds) else { return }
    defer { data.resetBytes(in: 0..<data.count) }

    clearWakeCredentials()

    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: Self.keychainAccount,
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecAttrSynchronizable as String: false,
    ]
    _ = SecItemAdd(query as CFDictionary, nil)
  }

  private func loadWakeCredentials() -> WakeCredentials? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: Self.keychainAccount,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
      kSecAttrSynchronizable as String: false,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
          var data = item as? Data else {
      return nil
    }
    defer { data.resetBytes(in: 0..<data.count) }
    return try? JSONDecoder().decode(WakeCredentials.self, from: data)
  }

  public func clearWakeCredentials() {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.keychainService,
      kSecAttrAccount as String: Self.keychainAccount,
      kSecAttrSynchronizable as String: false,
    ]
    _ = SecItemDelete(query as CFDictionary)
  }

  // MARK: - Pinned URLSession Bridge

  private static func makePinnedSession(for url: URL) -> URLSession? {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 12
    config.timeoutIntervalForResource = 15

    let sel = NSSelectorFromString("makePinnedSessionWithConfiguration:")
    if let cls = NSClassFromString("GdotTlsPinningBridge") as? NSObject.Type,
       cls.responds(to: sel),
       let session = cls.perform(sel, with: config)?.takeUnretainedValue() as? URLSession {
      return session
    }

    // Fail closed for HTTPS when GdotTlsPinningBridge is unavailable (never fall back to unpinned OS trust).
    if url.scheme?.lowercased() == "https" {
      return nil
    }
    return URLSession(configuration: config)
  }

  // MARK: - Background Refresh Handler

  @available(iOS 13.0, *)
  private func handleAppRefresh(task: BGAppRefreshTask) {
    scheduleNextAppRefresh()
    // P2-02: always shred expired time-bucket keys and delete expired media/temp files on wake.
    _ = Self.reapConfiguredManifest()

    lock.lock()
    var baseUrl = apiBaseUrl
    var token = accessToken
    var version = clientVersion
    var active = isRunning
    lock.unlock()

    // Cold wake after app termination: hydrate narrow notify credentials from Keychain.
    if (!active || baseUrl == nil || token == nil), let saved = loadWakeCredentials() {
      baseUrl = saved.apiBaseUrl
      token = saved.accessToken
      version = saved.clientVersion
      active = true
      lock.lock()
      self.apiBaseUrl = saved.apiBaseUrl
      self.accessToken = saved.accessToken
      self.clientVersion = saved.clientVersion
      self.isRunning = true
      lock.unlock()
    }

    guard active, let baseUrl, let token, let url = URL(string: "\(baseUrl)/v1/messages/pending") else {
      task.setTaskCompleted(success: true)
      return
    }

    guard let session = Self.makePinnedSession(for: url) else {
      lock.lock()
      isConnected = false
      reconnectAttempts += 1
      lock.unlock()
      task.setTaskCompleted(success: false)
      return
    }

    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.timeoutInterval = 12
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue(version, forHTTPHeaderField: "X-Gdot-Client")
    request.setValue("application/json", forHTTPHeaderField: "Accept")

    let dataTask = session.dataTask(with: request) { [weak self] data, response, error in
      defer { session.finishTasksAndInvalidate() }
      guard let self else {
        task.setTaskCompleted(success: false)
        return
      }

      if error != nil {
        self.lock.lock()
        self.isConnected = false
        self.reconnectAttempts += 1
        self.lock.unlock()
        task.setTaskCompleted(success: false)
        return
      }

      let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
      let ok = (200..<300).contains(statusCode)

      self.lock.lock()
      self.isConnected = ok
      if ok {
        self.reconnectAttempts = 0
      } else {
        self.reconnectAttempts += 1
      }
      let wakeCallback = self.onWakeEvent
      lock.unlock()

      if ok, let data, Self.hasPendingEnvelopes(data) {
        wakeCallback?([
          "source": "bg_app_refresh",
          "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ])
        self.postGenericPendingNotificationIfBackgrounded()
      }

      task.setTaskCompleted(success: ok)
    }

    task.expirationHandler = {
      dataTask.cancel()
      session.invalidateAndCancel()
    }

    dataTask.resume()
  }

  private func postGenericPendingNotificationIfBackgrounded() {
    DispatchQueue.main.async { [weak self] in
      guard UIApplication.shared.applicationState != .active else {
        return
      }
      // Generic privacy-safe alert only: zero sender names, chat titles, or message previews.
      self?.showLocalNotification(
        title: "GDOT Chat",
        body: "New encrypted message",
        identifier: Self.pendingNotificationIdentifier
      )
    }
  }

  // MARK: - Helpers & P2-02 Expiry Reaper

  /// Derives the HTTP(S) API root from a SignalR hub URL such as https://chat.example.com/hubs/messages.
  private static func deriveApiBaseUrl(fromHubUrl hubUrl: String) -> String? {
    guard var components = URLComponents(string: hubUrl) else { return nil }
    if components.scheme == "wss" { components.scheme = "https" }
    if components.scheme == "ws" { components.scheme = "http" }
    components.path = ""
    components.query = nil
    components.fragment = nil
    return components.url?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
  }

  private static func reapConfiguredManifest(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> [String: Any] {
    let empty: [String: Any] = ["shreddedBuckets": 0, "deletedFiles": 0, "clearedNotifications": false, "deferredDueToLock": false]
    guard let rawPath = UserDefaults.standard.string(forKey: expiryManifestDefaultsKey), !rawPath.isEmpty else {
      return empty
    }
    let manifestUrl = normalizeFileUrl(rawPath)
    let data: Data
    do {
      data = try Data(contentsOf: manifestUrl)
    } catch {
      // Under NSFileProtectionComplete, background wake while locked cannot read Documents/.
      // Return gracefully and preserve the manifest so catch-up runs on next unlock.
      return ["shreddedBuckets": 0, "deletedFiles": 0, "clearedNotifications": false, "deferredDueToLock": true]
    }
    guard var root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      return empty
    }

    var shreddedBuckets = 0
    if var buckets = root["buckets"] as? [String: [String: Any]] {
      for (id, entry) in buckets {
        if let exp = (entry["expiresAtMs"] as? NSNumber)?.int64Value, exp <= nowMs {
          buckets.removeValue(forKey: id)
          shreddedBuckets += 1
        }
      }
      root["buckets"] = buckets
    }

    var deletedFiles = 0
    var filesChanged = false
    var deferredDueToLock = false
    if let files = root["files"] as? [[String: Any]] {
      let allowedRoots = sandboxRoots()
      let fm = FileManager.default
      var kept: [[String: Any]] = []
      for entry in files {
        guard let path = entry["path"] as? String,
              let exp = (entry["expiresAtMs"] as? NSNumber)?.int64Value else {
          continue
        }
        if exp <= nowMs {
          let targetUrl = normalizeFileUrl(path).standardizedFileURL
          if !isInsideSandbox(targetUrl, roots: allowedRoots) {
            filesChanged = true
          } else if zeroAndDelete(targetUrl) {
            deletedFiles += 1
            filesChanged = true
          } else if fm.fileExists(atPath: targetUrl.path) {
            // File is still on disk (e.g. locked under NSFileProtectionComplete):
            // keep the entry in the manifest so next unlock catches up cleanly.
            kept.append(entry)
            deferredDueToLock = true
          } else {
            filesChanged = true
          }
        } else {
          kept.append(entry)
        }
      }
      root["files"] = kept
    }

    var notifyExpired = 0
    if let notify = root["notifyExpiresAtMs"] as? [NSNumber] {
      let keptNotify = notify.filter { $0.int64Value > nowMs }
      notifyExpired = notify.count - keptNotify.count
      root["notifyExpiresAtMs"] = keptNotify
    }

    let changed = shreddedBuckets > 0 || filesChanged || notifyExpired > 0
    if changed {
      if let updated = try? JSONSerialization.data(withJSONObject: root) {
        zeroFileBytes(manifestUrl)
        try? updated.write(to: manifestUrl, options: .atomic)
      }
      let center = UNUserNotificationCenter.current()
      center.removeAllDeliveredNotifications()
      center.removeAllPendingNotificationRequests()
    }

    return [
      "shreddedBuckets": shreddedBuckets,
      "deletedFiles": deletedFiles,
      "clearedNotifications": changed,
      "deferredDueToLock": deferredDueToLock,
    ]
  }

  private static func normalizeFileUrl(_ raw: String) -> URL {
    if raw.hasPrefix("file://"), let url = URL(string: raw) {
      return url
    }
    return URL(fileURLWithPath: raw)
  }

  private static func sandboxRoots() -> [String] {
    let fm = FileManager.default
    var roots: [String] = []
    if let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first {
      roots.append(docs.standardizedFileURL.path)
    }
    if let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask).first {
      roots.append(caches.standardizedFileURL.path)
    }
    roots.append(URL(fileURLWithPath: NSTemporaryDirectory()).standardizedFileURL.path)
    return roots
  }

  private static func isInsideSandbox(_ url: URL, roots: [String]) -> Bool {
    let path = url.standardizedFileURL.path
    for root in roots {
      let prefix = root.hasSuffix("/") ? root : root + "/"
      if path.hasPrefix(prefix) { return true }
    }
    return false
  }

  private static func zeroFileBytes(_ url: URL) {
    guard let handle = try? FileHandle(forUpdating: url) else { return }
    defer { try? handle.close() }
    let size = handle.seekToEndOfFile()
    guard size > 0 else { return }
    handle.seek(toFileOffset: 0)
    let zeros = Data(count: Int(min(size, 8192)))
    var remaining = size
    while remaining > 0 {
      let chunk = Int(min(remaining, UInt64(zeros.count)))
      handle.write(chunk == zeros.count ? zeros : Data(count: chunk))
      remaining -= UInt64(chunk)
    }
    handle.synchronizeFile()
  }

  private static func zeroAndDelete(_ url: URL) -> Bool {
    let fm = FileManager.default
    guard fm.fileExists(atPath: url.path) else { return false }
    zeroFileBytes(url)
    do {
      try fm.removeItem(at: url)
      return true
    } catch {
      return false
    }
  }

  private static func hasPendingEnvelopes(_ data: Data) -> Bool {
    guard let json = try? JSONSerialization.jsonObject(with: data) else {
      return false
    }
    if let arr = json as? [Any] {
      return !arr.isEmpty
    }
    if let dict = json as? [String: Any], let items = dict["items"] as? [Any] {
      return !items.isEmpty
    }
    return false
  }
}

/// Forwards UNUserNotificationCenter delegate callbacks to any existing delegate (e.g. Expo's)
/// while extracting only the opaque FEAT-26 notification route token on tap.
private final class GdotNotificationDelegateProxy: NSObject, UNUserNotificationCenterDelegate {
  private weak var previousDelegate: UNUserNotificationCenterDelegate?

  init(forwardingTo previous: UNUserNotificationCenterDelegate?) {
    self.previousDelegate = previous
    super.init()
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    if let prev = previousDelegate,
       prev.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))) {
      prev.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: completionHandler)
    } else {
      completionHandler([])
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    GdotBackgroundSyncCoordinator.shared.handleNotificationTap(
      userInfo: response.notification.request.content.userInfo
    )
    if let prev = previousDelegate,
       prev.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))) {
      prev.userNotificationCenter?(center, didReceive: response, withCompletionHandler: completionHandler)
    } else {
      completionHandler()
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    openSettingsFor notification: UNNotification?
  ) {
    if let prev = previousDelegate,
       prev.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:openSettingsFor:))) {
      prev.userNotificationCenter?(center, openSettingsFor: notification)
    }
  }
}
