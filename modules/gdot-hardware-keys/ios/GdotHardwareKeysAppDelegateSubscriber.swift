import ExpoModulesCore
import Foundation
import UIKit

/// Excludes Documents/ and Library/Application Support/ from iCloud and Finder/iTunes backups
/// at launch (full parity with Android allowBackup="false" and data_extraction_rules.xml).
public final class GdotHardwareKeysAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    Self.excludeSensitiveDirectoriesFromBackup()
    return true
  }

  public static func excludeSensitiveDirectoriesFromBackup() {
    let fm = FileManager.default
    let searchPaths: [FileManager.SearchPathDirectory] = [
      .documentDirectory,
      .applicationSupportDirectory,
    ]
    for dir in searchPaths {
      guard var url = fm.urls(for: dir, in: .userDomainMask).first else {
        continue
      }
      if !fm.fileExists(atPath: url.path) {
        try? fm.createDirectory(at: url, withIntermediateDirectories: true)
      }
      var resourceValues = URLResourceValues()
      resourceValues.isExcludedFromBackup = true
      try? url.setResourceValues(resourceValues)
    }
  }
}
