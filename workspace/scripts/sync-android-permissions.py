#!/usr/bin/env python3
"""Inject the runtime permissions Workspace needs into the generated Android
manifest.

`tauri android init` generates `src-tauri/gen/android/app/src/main/AndroidManifest.xml`
from a template that does NOT include microphone or camera permissions. Without
them, `getUserMedia({audio})` (voice input) and `getUserMedia({video})` (camera
capture) fail on Android with a permission error, and the OS never even shows
the runtime prompt.

This script adds the missing `<uses-permission>` entries idempotently, so it is
safe to run after every `android init` (like sync-android-icons.py).

Usage: python3 sync-android-permissions.py
       [--manifest src-tauri/gen/android/app/src/main/AndroidManifest.xml]
"""

from __future__ import annotations

import argparse
import os
import sys

# Permissions the app needs. RECORD_AUDIO powers voice input (MediaRecorder);
# CAMERA powers the camera-capture modal. Both are dangerous permissions that
# Android also requires the app to request at runtime (handled in the web layer
# via getUserMedia, which triggers the OS prompt once declared here).
PERMISSIONS = [
    "android.permission.RECORD_AUDIO",
    "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.CAMERA",
]
# CAMERA implies the app "uses" camera features; declaring this lets the store
# and OS treat it as an optional hardware feature so devices without a camera
# can still install it.
FEATURES = [
    ("android.hardware.camera", "false"),
    ("android.hardware.microphone", "false"),
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--manifest",
        default="src-tauri/gen/android/app/src/main/AndroidManifest.xml",
    )
    args = parser.parse_args()

    path = args.manifest
    if not os.path.isfile(path):
        print(f"error: manifest not found at {path}", file=sys.stderr)
        return 1

    with open(path, "r", encoding="utf-8") as f:
        text = f.read()

    # Insert permissions/features right after the opening <manifest ...> tag.
    insert_lines = []
    for perm in PERMISSIONS:
        if f'android:name="{perm}"' not in text:
            insert_lines.append(f'    <uses-permission android:name="{perm}" />')
    for feat, required in FEATURES:
        if f'android:name="{feat}"' not in text:
            insert_lines.append(
                f'    <uses-feature android:name="{feat}" android:required="{required}" />'
            )

    if not insert_lines:
        print("Android permissions already present; nothing to do.")
        return 0

    # Find the end of the opening <manifest ...> tag (the first '>' after it).
    idx = text.find("<manifest")
    if idx == -1:
        print("error: <manifest> tag not found", file=sys.stderr)
        return 1
    close = text.find(">", idx)
    if close == -1:
        print("error: malformed <manifest> tag", file=sys.stderr)
        return 1

    head = text[: close + 1]
    tail = text[close + 1 :]
    new_text = head + "\n" + "\n".join(insert_lines) + tail

    with open(path, "w", encoding="utf-8") as f:
        f.write(new_text)

    print(f"Injected {len(insert_lines)} permission/feature line(s) into {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())