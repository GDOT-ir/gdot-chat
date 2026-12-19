import ExpoModulesCore

public class GdotApkUpdaterModule: Module {
  public func definition() -> ModuleDefinition {
    Name("GdotApkUpdater")

    Function("isSupported") { false }
    Function("getSupportedAbis") { [String]() }
    Function("getInstalledVersionCode") { 0 }
    Function("canRequestPackageInstalls") { false }

    AsyncFunction("openUnknownAppSourcesSettings") { () -> Bool in
      return false
    }

    AsyncFunction("downloadAndVerifyApk") {
      (_ url: String, _ versionCode: Int, _ expectedSha256Hex: String, _ expectedSizeBytes: Double) -> [String: Any] in
      throw NSError(
        domain: "GdotApkUpdater",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "Self-hosted APK updates are only supported on Android."],
      )
    }

    AsyncFunction("installApk") { (_ localPath: String) -> Bool in
      return false
    }

    AsyncFunction("clearCachedUpdates") { () -> Int in
      return 0
    }
  }
}
