package expo.modules.gdotbackgroundsync

import android.app.job.JobParameters
import android.app.job.JobService
import java.util.concurrent.Executors

/**
 * P2-02: Android JobScheduler service that runs ExpiryReaper even when the app is killed
 * and the dataSync foreground service is not running (zero external Gradle dependencies).
 */
class GdotExpiryReaperJobService : JobService() {
  private val executor = Executors.newSingleThreadExecutor()

  override fun onStartJob(params: JobParameters?): Boolean {
    executor.execute {
      try {
        ExpiryReaper.reap(applicationContext)
      } catch (_: Throwable) {
        // Best-effort; never crash the background job.
      } finally {
        jobFinished(params, false)
      }
    }
    return true
  }

  override fun onStopJob(params: JobParameters?): Boolean = false

  override fun onDestroy() {
    executor.shutdownNow()
    super.onDestroy()
  }
}
