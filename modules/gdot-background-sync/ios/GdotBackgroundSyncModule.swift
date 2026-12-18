import ExpoModulesCore

public class GdotBackgroundSyncModule: Module {
  public func definition() -> ModuleDefinition {
    Name("GdotBackgroundSync")

    Function("isSupported") { false }

    Function("getStatus") {
      return [
        "running": false,
        "connected": false,
        "reconnectAttempts": 0,
      ]
    }

    Function("isIgnoringBatteryOptimizations") { true }

    AsyncFunction("startService") { (_ hubUrl: String, _ accessToken: String, _ clientVersion: String) -> Bool in
      return false
    }

    AsyncFunction("stopService") { () -> Bool in
      return true
    }

    AsyncFunction("requestIgnoreBatteryOptimizations") { () -> Bool in
      return false
    }

    AsyncFunction("cancelAllNotifications") { () -> Bool in
      return true
    }
  }
}
