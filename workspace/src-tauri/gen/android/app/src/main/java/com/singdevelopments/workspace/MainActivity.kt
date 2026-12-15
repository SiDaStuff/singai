package com.singdevelopments.workspace

import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.View

class MainActivity : TauriActivity() {
  private fun updateSystemBars(uiMode: Int) {
    val night = (uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    val color = if (night) Color.rgb(13, 17, 23) else Color.WHITE
    window.statusBarColor = color
    window.navigationBarColor = color
    window.decorView.setBackgroundColor(color)
    var lightFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      lightFlags = lightFlags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
    }
    val currentFlags = window.decorView.systemUiVisibility
    window.decorView.systemUiVisibility = if (night) currentFlags and lightFlags.inv() else currentFlags or lightFlags
  }

  private fun installImeInsets() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return
    val content = findViewById<View>(android.R.id.content) ?: return
    val originalBottom = content.paddingBottom
    val decor = window.decorView
    decor.setOnApplyWindowInsetsListener { _, insets ->
      val visible = insets.isVisible(android.view.WindowInsets.Type.ime())
      val imeBottom = if (visible) insets.getInsets(android.view.WindowInsets.Type.ime()).bottom else 0
      content.setPadding(content.paddingLeft, content.paddingTop, content.paddingRight, originalBottom + imeBottom)
      insets
    }
    decor.requestApplyInsets()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    updateSystemBars(resources.configuration.uiMode)
    installImeInsets()
  }
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    updateSystemBars(newConfig.uiMode)
  }
}
