#!/usr/bin/env python3
"""Fix the Android status bar after `tauri android init`.

`env(safe-area-inset-*)` is NOT supported in the Android System WebView (it
returns 0), and Android 15+ (targetSdk >= 35) forces edge-to-edge drawing — so
the app's content slides under the status bar. On a light (white) app theme the
status-bar icons (clock/battery/signal) also default to WHITE, making them
invisible against the white background.

This script patches the generated app theme (after `tauri android init`, before
`tauri android build`) so the OS reserves the status-bar area and draws readable
icons:

  * android:windowOptOutEdgeToEdgeEnforcement=true  -> content is inset BELOW the
    status bar again. Honored on API 35, and IGNORED when targetSdk >= 36, so
    the build must pin targetSdk = 35 for this to take effect (the CI
    "Align Android SDK" step clamps targetSdk to 35 while leaving compileSdk at
    the newest installed platform).
  * android:windowLightStatusBar=true               -> DARK status-bar icons
    (visible on the light/white app theme).
  * android:statusBarColor=#FFFFFF                  -> status bar matches the app.
  * android:windowLightNavigationBar=true + navigationBarColor=#FFFFFF.

ALSO patches the generated `MainActivity.kt`: the Tauri template calls
`enableEdgeToEdge()` in `onCreate`, which RE-APPLIES edge-to-edge at runtime and
STOMPS the theme attributes above (transparent bars, light icons following the
SYSTEM dark mode — not the app's). Removing that call lets the theme govern the
bars again. Without this, the theme patch alone silently does nothing.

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


def patch_theme_file(path: str, theme_name: str) -> bool | None:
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
    for name, value in ATTRS:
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
    found: list[str] = []
    for theme_name in theme_names:
        theme_found = False
        for root, _dirs, files in os.walk(res_values):
            for fname in files:
                if fname not in ("themes.xml", "styles.xml"):
                    continue
                path = os.path.join(root, fname)
                result = patch_theme_file(path, theme_name)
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
    main_activity = os.path.join(gen, "app/src/main/MainActivity.kt")
    if os.path.isfile(main_activity):
        if patch_main_activity(main_activity):
            patched = True
    else:
        print(
            f"note: MainActivity.kt not found at {main_activity} (skipping edge-to-edge removal)",
            file=sys.stderr,
        )

    print(
        "Android status bar theme patched." if patched
        else "Android status bar theme already up to date."
    )
    return 0


def patch_main_activity(path: str) -> bool:
    """Strip the runtime `enableEdgeToEdge()` call (and its import) from the
    generated MainActivity.kt. Returns True when the file was modified."""
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()
    new_text = text.replace(
        "import androidx.activity.enableEdgeToEdge\n", ""
    ).replace("    enableEdgeToEdge()\n", "")
    if new_text == text:
        print(f"  {os.path.basename(path)}: enableEdgeToEdge already absent")
        return False
    with open(path, "w", encoding="utf-8") as f:
        f.write(new_text)
    print(f"  {os.path.basename(path)}: removed runtime enableEdgeToEdge()")
    return True


if __name__ == "__main__":
    raise SystemExit(main())