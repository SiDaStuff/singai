package com.singdevelopments.workspace

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import app.tauri.plugin.Invoke
import java.io.File
import kotlin.concurrent.thread

/** This implementation is compiled only for direct APK distribution. */
internal object Updates {
    @Suppress("DEPRECATION")
    fun isPlayManaged(activity: Activity): Boolean {
        val pm = activity.packageManager
        val installer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            pm.getInstallSourceInfo(activity.packageName).installingPackageName
        } else pm.getInstallerPackageName(activity.packageName)
        return installer == "com.android.vending"
    }

    @Suppress("DEPRECATION")
    private fun PackageInfo.signers(): Set<Signature> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        signingInfo?.apkContentsSigners?.toSet().orEmpty()
    } else signatures?.toSet().orEmpty()

    @Suppress("DEPRECATION")
    private fun verify(activity: Activity, file: File, version: String) {
        val pm = activity.packageManager
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else PackageManager.GET_SIGNATURES
        val current = pm.getPackageInfo(activity.packageName, flags)
        val next = pm.getPackageArchiveInfo(file.absolutePath, flags)
            ?: error("The downloaded APK is invalid. Download the update again.")
        check(next.packageName == activity.packageName && next.versionName == version &&
            PackageInfoCompat.getLongVersionCode(next) > PackageInfoCompat.getLongVersionCode(current)) {
            "This APK does not match the expected Workspace update."
        }
        val trusted = current.signers()
        check(trusted.isNotEmpty() && next.signers() == trusted) {
            "The APK signature does not match this installation of Workspace."
        }
    }

    fun verifyOrInstall(activity: Activity, invoke: Invoke, install: Boolean) {
        val version = invoke.getArgs().getString("version")
        val file = File(activity.cacheDir, "Workspace-update.apk")
        // APK parsing and certificate verification can take time on mobile devices.
        thread(name = "Workspace APK verification") {
            try {
                check(!isPlayManaged(activity)) { "Update Workspace through Google Play." }
                verify(activity, file, version)
                if (!install) invoke.resolve() else activity.runOnUiThread { launch(activity, file, invoke) }
            } catch (e: Exception) {
                invoke.reject(e.message ?: "Could not verify the Workspace update.")
            }
        }
    }

    private fun launch(activity: Activity, file: File, invoke: Invoke) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.fromParts("package", activity.packageName, null)))
                invoke.reject("Allow installs from Workspace in Android settings, then tap Install update again.")
                return
            }
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            })
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Could not open the Android installer. Check install permissions and try again.")
        }
    }
}
