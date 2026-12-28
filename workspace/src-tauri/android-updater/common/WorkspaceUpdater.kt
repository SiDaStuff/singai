package com.singdevelopments.workspace

import android.app.Activity
import android.os.Build
import android.view.HapticFeedbackConstants as Feedback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.install.model.UpdateAvailability

@TauriPlugin
class WorkspaceUpdater(private val activity: Activity) : Plugin(activity) {
    @Command
    fun haptic(invoke: Invoke) {
        val kind = invoke.getArgs().getString("kind")
        val effect = when {
            kind == "error" && Build.VERSION.SDK_INT >= 30 -> Feedback.REJECT
            kind == "success" && Build.VERSION.SDK_INT >= 30 -> Feedback.CONFIRM
            kind == "tap" -> Feedback.CLOCK_TICK
            else -> Feedback.VIRTUAL_KEY
        }
        activity.runOnUiThread {
            if (activity.hasWindowFocus()) activity.window.decorView.performHapticFeedback(effect)
            invoke.resolve()
        }
    }

    @Command
    fun checkStore(invoke: Invoke) {
        if (!Updates.isPlayManaged(activity)) {
            invoke.resolveObject(mapOf("play" to false))
            return
        }
        // A GitHub release can precede Play approval or a staged rollout.
        AppUpdateManagerFactory.create(activity).appUpdateInfo
            .addOnSuccessListener { info ->
                val available = info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE
                val code = info.availableVersionCode()
                // Tauri's default Android versionCode packs three decimal groups.
                val version = if (available) "${code / 1000000}.${code / 1000 % 1000}.${code % 1000}" else null
                invoke.resolveObject(mapOf("play" to true, "version" to version))
            }
            .addOnFailureListener { invoke.reject("Google Play could not check for updates. Try again later.") }
    }

    @Command
    fun verify(invoke: Invoke) = Updates.verifyOrInstall(activity, invoke, install = false)

    @Command
    fun install(invoke: Invoke) = Updates.verifyOrInstall(activity, invoke, install = true)
}
