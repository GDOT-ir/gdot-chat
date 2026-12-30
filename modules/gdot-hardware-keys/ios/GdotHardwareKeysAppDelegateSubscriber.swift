import ExpoModulesCore
import Foundation
import UIKit

/// Excludes Documents/ and Library/Application Support/ from iCloud and Finder/iTunes backups
/// at launch (full parity with Android allowBackup="false" and data_extraction_rules.xml),
/// and explicitly applies NSFileProtectionComplete (FileProtectionType.complete) to Documents
/// (including SQLCipher DB and encrypted media), Library/Application Support, and Caches.
public final class GdotHardwareKeysAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    Self.excludeSensitiveDirectoriesFromBackup()
    Self.applyCompleteFileProtection()
    return true
  }

  public func applicationProtectedDataDidBecomeAvailable(_ application: UIApplication) {
    Self.applyCompleteFileProtection()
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

  /// Explicitly sets FileProtectionType.complete (NSFileProtectionComplete) on Documents
  /// (SQLCipher DB, media, manifests), Library/Application Support, and Caches, plus all
  /// existing subdirectories and files inside them. Locked-state errors are skipped safely
  /// and retried when protected data becomes available on unlock.
  public static func applyCompleteFileProtection() {
    let fm = FileManager.default
    let attrs: [FileAttributeKey: Any] = [
      .protectionKey: FileProtectionType.complete,
    ]
    let searchPaths: [FileManager.SearchPathDirectory] = [
      .documentDirectory,
      .applicationSupportDirectory,
      .cachesDirectory,
    ]
    for dir in searchPaths {
      guard let rootUrl = fm.urls(for: dir, in: .userDomainMask).first else {
        continue
      }
      if !fm.fileExists(atPath: rootUrl.path) {
        try? fm.createDirectory(at: rootUrl, withIntermediateDirectories: true, attributes: attrs)
      } else {
        try? fm.setAttributes(attrs, ofItemAtPath: rootUrl.path)
      }
      guard let enumerator = fm.enumerator(
        at: rootUrl,
        includingPropertiesForKeys: nil,
        options: [.skipsPackageDescendants]
      ) else {
        continue
      }
      for case let itemUrl as URL in enumerator {
        try? fm.setAttributes(attrs, ofItemAtPath: itemUrl.path)
      }
    }
  }
}
