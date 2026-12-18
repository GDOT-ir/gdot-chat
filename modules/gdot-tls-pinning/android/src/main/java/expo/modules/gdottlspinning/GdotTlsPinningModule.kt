package expo.modules.gdottlspinning

import android.content.Intent
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class GdotTlsPinningModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("GdotTlsPinning")

    OnCreate {
      GdotTlsPinningInstaller.install()
    }

    Function("setPins") { json: String ->
      GdotTlsPinningInstaller.install()
      PinTable.shared.setPinsJson(json)
    }

    Function("clearPins") {
      PinTable.shared.clear()
    }

    Function("pinnedHostCount") {
      PinTable.shared.count()
    }

    Function("lastFailure") { host: String ->
      PinTable.shared.lastFailureJson(host)
    }

    AsyncFunction("probe") { host: String, port: Int ->
      TlsProbe.probe(host, port)
    }

    Function("restartApp") {
      val ctx = appContext.reactContext
      val launch = ctx?.packageManager?.getLaunchIntentForPackage(ctx.packageName)
      if (ctx != null && launch != null) {
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        Handler(Looper.getMainLooper()).post {
          ctx.startActivity(launch)
          Runtime.getRuntime().exit(0)
        }
      }
    }

    Function("platformStatus") {
      "verified"
    }
  }
}
