package expo.modules.gdotbackgroundsync

/**
 * SEC-29: decides which Android screen the "Allow unrestricted battery" button opens.
 *
 * - The direct one-tap prompt (Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS) requires the
 *   REQUEST_IGNORE_BATTERY_OPTIMIZATIONS permission, which only the intranet flavor declares. Google Play
 *   restricts that permission, so the play flavor does not declare it and the direct prompt would throw
 *   a SecurityException (previously the button silently did nothing on play).
 * - Without the permission, open the standard battery-optimization settings list
 *   (Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS, API 23+, no permission needed), then the
 *   app's own App info page (Settings.ACTION_APPLICATION_DETAILS_SETTINGS, which links to Battery on
 *   stock Android and Samsung One UI), then the generic Settings app as a last resort.
 *
 * Pure Kotlin (no Android framework types) so it is unit-testable on the JVM.
 */
enum class BatterySettingsTarget {
  /** One-tap system dialog: Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS (needs the permission). */
  DIRECT_REQUEST,
  /** Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS: list where the user sets the app to "Not optimized". */
  BATTERY_OPTIMIZATION_SETTINGS,
  /** Settings.ACTION_APPLICATION_DETAILS_SETTINGS for this package (App info -> Battery). */
  APP_DETAILS_SETTINGS,
  /** Settings.ACTION_SETTINGS. */
  SYSTEM_SETTINGS,
}

object BatterySettingsTargets {
  const val REQUEST_IGNORE_BATTERY_OPTIMIZATIONS_PERMISSION =
    "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"

  /** Battery optimizations (Doze exemptions) exist since Android 6.0 (API 23). */
  const val MIN_SDK_BATTERY_OPTIMIZATIONS = 23

  /**
   * Ordered list of screens to try. The caller launches the first one that starts successfully.
   *
   * @param sdkInt Build.VERSION.SDK_INT
   * @param declaresDirectRequestPermission true when this build's merged manifest declares
   *   REQUEST_IGNORE_BATTERY_OPTIMIZATIONS (intranet flavor).
   */
  fun plan(sdkInt: Int, declaresDirectRequestPermission: Boolean): List<BatterySettingsTarget> {
    if (sdkInt < MIN_SDK_BATTERY_OPTIMIZATIONS) {
      return listOf(BatterySettingsTarget.SYSTEM_SETTINGS)
    }
    val fallback = listOf(
      BatterySettingsTarget.BATTERY_OPTIMIZATION_SETTINGS,
      BatterySettingsTarget.APP_DETAILS_SETTINGS,
      BatterySettingsTarget.SYSTEM_SETTINGS,
    )
    return if (declaresDirectRequestPermission) {
      listOf(BatterySettingsTarget.DIRECT_REQUEST) + fallback
    } else {
      fallback
    }
  }

  /** True when [requestedPermissions] (PackageInfo.requestedPermissions) contains the direct-prompt permission. */
  fun declaresDirectRequestPermission(requestedPermissions: Array<String>?): Boolean {
    return requestedPermissions?.any { it == REQUEST_IGNORE_BATTERY_OPTIMIZATIONS_PERMISSION } == true
  }
}
