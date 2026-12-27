package com.singdevelopments.workspace

import android.app.Activity
import app.tauri.plugin.Invoke

/** Play bundles never include the sideload installer or its manifest permission. */
internal object Updates {
    fun isPlayManaged(activity: Activity) = true

    fun verifyOrInstall(activity: Activity, invoke: Invoke, install: Boolean) {
        invoke.reject("Update Workspace through Google Play.")
    }
}
