import BackgroundTasks
import ExpoModulesCore
import Foundation
import UserNotifications

/// FEAT-04: iOS background sync native module using BGTaskScheduler (BGAppRefreshTask)
/// and URLSession lightweight /v1/messages/pending wake checks.
///
/// Works alongside APNs silent remote-notification wakes (UIBackgroundModes: remote-notification, fetch).
/// Handles iOS Simulator and restricted environments gracefully without crashing.
public final class GdotBackgroundSyncModule: Module {
  public static let backgroundTaskIdentifier = "com.gdotchat.app.background-sync"
  private static let earliestBeginIntervalSeconds: TimeInterval = 15 * 60

  private let lock = NSLock()
  private var isRegisteredWithScheduler = false
  private var isRunning = false
  private var isConnected = false
  private var reconnectAttempts = 0
  private var apiBaseUrl: String?
  private var accessToken: String?
  private var clientVersion: String = "0.4.0"

  public func definition() -> ModuleDefinition {
    Name("GdotBackgroundSync")

    Events("onBackgroundSyncWake")

    Function("isSupported") { () -> Bool in
      if #available(iOS 13.0, *) {
        return true
      }
      return false
    }

    Function("getStatus") { () -> [String: Any] in
      self.lock.lock()
      defer { self.lock.unlock() }
      return [
        "running": self.isRunning,
        "connected": self.isConnected,
        "reconnectAttempts": self.reconnectAttempts,
      ]
    }

    Function("isIgnoringBatteryOptimizations") { () -> Bool in
      // iOS manages background refresh via Low Power Mode / Background App Refresh rather than Android Doze exemptions.
      return !ProcessInfo.processInfo.isLowPowerModeEnabled
    }

    AsyncFunction("startService") { (hubUrl: String, accessToken: String, clientVersion: String) -> Bool in
      let trimmedHub = hubUrl.trimmingCharacters(in: .whitespacesAndNewlines)
      let trimmedToken = accessToken.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmedHub.isEmpty, !trimmedToken.isEmpty else {
        return false
      }

      self.lock.lock()
      self.apiBaseUrl = Self.deriveApiBaseUrl(fromHubUrl: trimmedHub)
      self.accessToken = trimmedToken
      self.clientVersion = clientVersion.isEmpty ? "0.4.0" : clientVersion
      self.isRunning = true
      self.lock.unlock()

      if #available(iOS 13.0, *) {
        self.ensureTaskRegistered()
        self.scheduleNextAppRefresh()
        return true
      }
      return false
    }

    AsyncFunction("stopService") { () -> Bool in
      self.lock.lock()
      self.isRunning = false
      self.isConnected = false
      self.accessToken = nil
      self.apiBaseUrl = nil
      self.reconnectAttempts = 0
      self.lock.unlock()

      if #available(iOS 13.0, *) {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.backgroundTaskIdentifier)
      }
      return true
    }

    AsyncFunction("requestIgnoreBatteryOptimizations") { () -> Bool in
      return !ProcessInfo.processInfo.isLowPowerModeEnabled
    }

    AsyncFunction("cancelAllNotifications") { () -> Bool in
      let center = UNUserNotificationCenter.current()
      center.removeAllDeliveredNotifications()
      center.removeAllPendingNotificationRequests()
      return true
    }
  }

  @available(iOS 13.0, *)
  private func ensureTaskRegistered() {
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
  private func scheduleNextAppRefresh() {
    let request = BGAppRefreshTaskRequest(identifier: Self.backgroundTaskIdentifier)
    request.earliestBeginDate = Date(timeIntervalSinceNow: Self.earliestBeginIntervalSeconds)
    do {
      try BGTaskScheduler.shared.submit(request)
    } catch {
      // Expected on iOS Simulator or when Background App Refresh is disabled by the user; do not crash.
    }
  }

  @available(iOS 13.0, *)
  private func handleAppRefresh(task: BGAppRefreshTask) {
    scheduleNextAppRefresh()

    lock.lock()
    let baseUrl = apiBaseUrl
    let token = accessToken
    let version = clientVersion
    let active = isRunning
    lock.unlock()

    guard active, let baseUrl, let token, let url = URL(string: "\(baseUrl)/v1/messages/pending") else {
      task.setTaskCompleted(success: true)
      return
    }

    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.timeoutInterval = 12
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue(version, forHTTPHeaderField: "X-Gdot-Client")
    request.setValue("application/json", forHTTPHeaderField: "Accept")

    let dataTask = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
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
      self.lock.unlock()

      if ok, let data, Self.hasPendingEnvelopes(data) {
        self.sendEvent("onBackgroundSyncWake", [
          "source": "bg_app_refresh",
          "timestamp": Int(Date().timeIntervalSince1970 * 1000),
        ])
      }

      task.setTaskCompleted(success: ok)
    }

    task.expirationHandler = {
      dataTask.cancel()
    }

    dataTask.resume()
  }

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
