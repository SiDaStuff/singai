#!/usr/bin/env python3
"""Match Android system bars to the active OS light/dark appearance.

`env(safe-area-inset-*)` is NOT supported in the Android System WebView (it
returns 0), and Android 15+ (targetSdk >= 35) forces edge-to-edge drawing — so
the app's content slides under the status bar. On a light (white) app theme the
status-bar icons (clock/battery/signal) also default to WHITE, making them
invisible against the white background.

This script patches the generated app theme (after `tauri android init`, before
`tauri android build`) so the OS reserves the status-bar area and uses readable
system-bar colors for both light and dark OS appearances:

  * android:windowOptOutEdgeToEdgeEnforcement=true  -> content is inset BELOW the
    status bar again. Honored on API 35, and IGNORED when targetSdk >= 36, so
    the build must pin targetSdk = 35 for this to take effect (the CI
    "Align Android SDK" step clamps targetSdk to 35 while leaving compileSdk at
    the newest installed platform).
  * Light appearance: dark status-bar icons on white system bars.
  * Dark appearance: light status-bar icons on dark system bars.

ALSO patches the generated `MainActivity.kt`: the Tauri template calls
`enableEdgeToEdge()` in `onCreate`, which RE-APPLIES edge-to-edge at runtime and
STOMPS the theme attributes above. Removing that call lets the OS-selected light
or dark resource theme govern the bars again. Without this, the theme patch alone
silently does nothing. On Android 15+ it also applies visible IME insets to the
WebView container, because edge-to-edge windows deliver keyboard insets without
automatically shrinking the WebView's layout bounds.

Idempotent and safe to run after every `android init` (like sync-android-*.py).

Usage: python3 sync-android-theme.py [--gen-dir src-tauri/gen/android]
"""

from __future__ import annotations

import argparse
import os
import re
import sys

# Attributes to ensure on the app theme, as (android-name, value).
ATTRS = [
    ("windowOptOutEdgeToEdgeEnforcement", "true"),
    ("windowLightStatusBar", "true"),
    ("statusBarColor", "#FFFFFF"),
    ("windowLightNavigationBar", "true"),
    ("navigationBarColor", "#FFFFFF"),
]
DARK_ATTRS = [
    ("windowOptOutEdgeToEdgeEnforcement", "true"),
    ("windowLightStatusBar", "false"),
    ("statusBarColor", "#0D1117"),
    ("windowLightNavigationBar", "false"),
    ("navigationBarColor", "#0D1117"),
]


def find_theme_names(manifest_path: str) -> list[str]:
    """Every @style/Theme referenced by android:theme in the manifest, in
    first-seen order (application and/or activity may each name one)."""
    try:
        with open(manifest_path, "r", encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return []
    seen: list[str] = []
    for m in re.finditer(r'android:theme="@style/([^"]+)"', text):
        name = m.group(1)
        if name not in seen:
            seen.append(name)
    return seen


def patch_theme_file(path: str, theme_name: str, attrs: list[tuple[str, str]]) -> bool | None:
    """Patch one values xml. Returns None if the theme isn't in this file,
    False if it was found but needed no change, True if it was modified."""
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()

    # Locate the <style name="Theme"> ... </style> block for the app theme.
    style_re = re.compile(
        r'(<style\s+name="' + re.escape(theme_name) + r'"[^>]*>)', re.IGNORECASE
    )
    m = style_re.search(text)
    if not m:
        return None
    open_tag = m.group(1)
    # A self-closing `<style ... />` has nothing to hold items. Expand it into
    # an open/close pair so the theme can be patched (and inherits cleanly).
    if open_tag.rstrip().endswith("/>"):
        expanded = open_tag.rstrip()[:-2].rstrip() + ">"
        text = text[: m.start(1)] + expanded + "</style>" + text[m.end(1):]
        m = re.search(
            r'(<style\s+name="' + re.escape(theme_name) + r'"[^>]*>)', text, re.IGNORECASE
        )
        open_tag = m.group(1)
    close = text.find("</style>", m.end())
    if close == -1:
        return None
    block = text[m.end():close]

    new_block = block
    additions = []
    corrected = 0
    for name, value in attrs:
        # Match the item both ways it can appear: the element form we inject
        # (`<item name="android:X">v</item>`) and an attribute on the open tag.
        item_re = re.compile(
            r'<item\s+name="android:' + re.escape(name) + r'"\s*>(.*?)</item>',
            re.IGNORECASE | re.DOTALL,
        )
        m_item = item_re.search(new_block)
        if m_item:
            if m_item.group(1).strip() != value:
                new_block = (
                    new_block[: m_item.start(1)] + value + new_block[m_item.end(1):]
                )
                corrected += 1
            continue
        attr_re = re.compile(
            r'(android:' + re.escape(name) + r'\s*=\s*")([^"]*)(")'
        )
        m_attr = attr_re.search(new_block)
        if m_attr:
            if m_attr.group(2) != value:
                new_block = new_block[: m_attr.start(2)] + value + new_block[m_attr.end(2):]
                corrected += 1
            continue
        additions.append(f'        <item name="android:{name}">{value}</item>')

    if not additions and not corrected:
        print(f"  {os.path.basename(path)}: attributes already present")
        return False

    if additions:
        new_block = new_block.rstrip() + "\n" + "\n".join(additions) + "\n    "
    new_text = text[: m.end()] + new_block + text[close:]
    with open(path, "w", encoding="utf-8") as f:
        f.write(new_text)
    parts = []
    if additions:
        parts.append(f"injected {len(additions)}")
    if corrected:
        parts.append(f"corrected {corrected}")
    print(f"  {os.path.basename(path)}: {', '.join(parts)} attribute(s)")
    return True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--gen-dir", default="src-tauri/gen/android")
    args = parser.parse_args()

    gen = args.gen_dir
    manifest = os.path.join(gen, "app/src/main/AndroidManifest.xml")
    if not os.path.isfile(manifest):
        print(f"error: manifest not found at {manifest}", file=sys.stderr)
        return 1

    theme_names = find_theme_names(manifest)
    if not theme_names:
        print(
            "error: could not find any android:theme @style in the manifest",
            file=sys.stderr,
        )
        return 1
    print(f"App theme(s): {', '.join(theme_names)}")

    res_values = os.path.join(gen, "app/src/main/res")
    patched = False
    if patch_window_soft_input_mode(manifest):
        patched = True
    found: list[str] = []
    for theme_name in theme_names:
        theme_found = False
        for root, _dirs, files in os.walk(res_values):
            for fname in files:
                if fname not in ("themes.xml", "styles.xml"):
                    continue
                path = os.path.join(root, fname)
                attrs = DARK_ATTRS if os.path.basename(root).startswith("values-night") else ATTRS
                result = patch_theme_file(path, theme_name, attrs)
                if result is not None:
                    theme_found = True
                    if result:
                        patched = True
        if theme_found:
            found.append(theme_name)
        else:
            # A manifest theme may legitimately live only in a library/theme
            # parent we can't see; don't fail the whole run over it as long as
            # at least one referenced theme was patched.
            print(
                f"  note: theme '{theme_name}' not found in app res (parent theme?)",
                file=sys.stderr,
            )

    if not found:
        print(
            f"error: none of {theme_names} found in any values/*.xml under {res_values}",
            file=sys.stderr,
        )
        return 1

    # The generated MainActivity template calls `enableEdgeToEdge()` in
    # onCreate, which re-applies edge-to-edge AT RUNTIME and overrides every
    # theme attribute patched above (transparent bars; icon brightness follows
    # the SYSTEM dark mode instead of the app). Remove the call + its import so
    # the theme is the single source of truth.
    main_activities: list[str] = []
    main_source = os.path.join(gen, "app/src/main")
    for root, _dirs, files in os.walk(main_source):
        if "MainActivity.kt" in files:
            main_activities.append(os.path.join(root, "MainActivity.kt"))
    if main_activities:
        for main_activity in main_activities:
            if patch_main_activity(main_activity):
                patched = True
    else:
        print(
            f"note: MainActivity.kt not found under {main_source} (skipping edge-to-edge removal)",
            file=sys.stderr,
        )

    print(
        "Android system-bar themes patched." if patched
        else "Android system-bar themes already up to date."
    )
    return 0


def patch_window_soft_input_mode(manifest_path: str) -> bool:
    """Ask Android to resize the WebView's available height when the IME opens."""
    with open(manifest_path, "r", encoding="utf-8") as f:
        text = f.read()
    activity = re.search(r"<activity\b[^>]*>", text, flags=re.DOTALL)
    if not activity:
        print("error: no activity element in AndroidManifest.xml", file=sys.stderr)
        return False
    tag = activity.group(0)
    mode = re.search(r'android:windowSoftInputMode="([^"]*)"', tag)
    if mode and mode.group(1) == "adjustResize":
        print("  AndroidManifest.xml: adjustResize already enabled")
        return False
    if mode:
        next_tag = tag[: mode.start(1)] + "adjustResize" + tag[mode.end(1):]
    else:
        next_tag = tag[:-1] + '\n            android:windowSoftInputMode="adjustResize">'
    new_text = text[: activity.start()] + next_tag + text[activity.end():]
    with open(manifest_path, "w", encoding="utf-8") as f:
        f.write(new_text)
    print("  AndroidManifest.xml: enabled adjustResize for the soft keyboard")
    return True


def patch_main_activity(path: str) -> bool:
    """Keep native system bars in sync as Android changes its night mode.

    The generated manifest handles `uiMode` in place, so Android does not
    recreate MainActivity when the user changes OS appearance. Theme resource
    colors alone therefore leave the existing system bars stale until restart.
    """
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()

    # Avoid stacking handlers if `tauri android build` regenerates the host.
    new_text = text.replace("import androidx.activity.enableEdgeToEdge\n", "").replace(
        "    enableEdgeToEdge()\n", ""
    )
    new_text = new_text.replace(
        '    android.util.Log.d("WorkspaceBars", "uiMode=$uiMode night=$night color=$color")\n',
        "",
    )
    if "import android.content.res.Configuration\n" not in new_text:
        new_text = new_text.replace(
            "import android.os.Bundle\n",
            "import android.content.res.Configuration\n"
            "import android.graphics.Color\n"
            "import android.os.Build\n"
            "import android.os.Bundle\n"
            "import android.view.View\n",
            1,
        )
    if "private fun updateSystemBars(uiMode: Int)" not in new_text:
        new_text = new_text.replace(
            "class MainActivity : TauriActivity() {\n",
            "class MainActivity : TauriActivity() {\n"
            "  private fun updateSystemBars(uiMode: Int) {\n"
            "    val night = (uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES\n"
            "    val color = if (night) Color.rgb(13, 17, 23) else Color.WHITE\n"
            "    window.statusBarColor = color\n"
            "    window.navigationBarColor = color\n"
            "    window.decorView.setBackgroundColor(color)\n"
            "    var lightFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR\n"
            "    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {\n"
            "      lightFlags = lightFlags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR\n"
            "    }\n"
            "    val currentFlags = window.decorView.systemUiVisibility\n"
            "    window.decorView.systemUiVisibility = if (night) currentFlags and lightFlags.inv() else currentFlags or lightFlags\n"
            "  }\n\n",
            1,
        )
    if "    window.decorView.setBackgroundColor(color)\n" not in new_text:
        new_text = new_text.replace(
            "    window.navigationBarColor = color\n",
            "    window.navigationBarColor = color\n"
            "    window.decorView.setBackgroundColor(color)\n",
            1,
        )
    ime_method = (
        "  private fun installImeInsets() {\n"
        "    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return\n"
        "    val content = findViewById<View>(android.R.id.content) ?: return\n"
        "    val originalBottom = content.paddingBottom\n"
        "    val decor = window.decorView\n"
        "    decor.setOnApplyWindowInsetsListener { _, insets ->\n"
        "      val visible = insets.isVisible(android.view.WindowInsets.Type.ime())\n"
        "      val imeBottom = if (visible) insets.getInsets(android.view.WindowInsets.Type.ime()).bottom else 0\n"
        "      content.setPadding(content.paddingLeft, content.paddingTop, content.paddingRight, originalBottom + imeBottom)\n"
        "      insets\n"
        "    }\n"
        "    decor.requestApplyInsets()\n"
        "  }\n\n"
    )
    if "private fun installImeInsets()" in new_text:
        start = new_text.index("  private fun installImeInsets()")
        end = new_text.index("  override fun onCreate", start)
        new_text = new_text[:start] + ime_method + new_text[end:]
    else:
        new_text = new_text.replace(
            "  override fun onCreate(savedInstanceState: Bundle?) {\n",
            ime_method + "  override fun onCreate(savedInstanceState: Bundle?) {\n",
            1,
        )
    if "updateSystemBars(resources.configuration.uiMode)" not in new_text:
        new_text = new_text.replace(
            "    super.onCreate(savedInstanceState)\n",
            "    super.onCreate(savedInstanceState)\n"
            "    updateSystemBars(resources.configuration.uiMode)\n",
            1,
        )
    if "    installImeInsets()\n" not in new_text:
        new_text = new_text.replace(
            "    updateSystemBars(resources.configuration.uiMode)\n",
            "    updateSystemBars(resources.configuration.uiMode)\n"
            "    installImeInsets()\n",
            1,
        )
    if "override fun onConfigurationChanged(newConfig: Configuration)" not in new_text:
        closing = new_text.rfind("}")
        if closing == -1:
            print(f"error: no class closing brace in {path}", file=sys.stderr)
            return False
        new_text = (
            new_text[:closing]
            + "  override fun onConfigurationChanged(newConfig: Configuration) {\n"
            + "    super.onConfigurationChanged(newConfig)\n"
            + "    updateSystemBars(newConfig.uiMode)\n"
            + "  }\n"
            + new_text[closing:]
        )
    if new_text == text:
        print(f"  {os.path.basename(path)}: system-bar updater already installed")
        return False
    with open(path, "w", encoding="utf-8") as f:
        f.write(new_text)
    print(f"  {os.path.basename(path)}: installed live system-bar theme updates")
    return True


if __name__ == "__main__":
    raise SystemExit(main())
