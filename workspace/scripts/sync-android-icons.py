#!/usr/bin/env python3
"""Sync the Workspace Android launcher icons into the generated project.

`tauri android init` writes its OWN bundled default template icons into
`src-tauri/gen/android/app/src/main/res/` (the orange/blue Tauri logo) and does
NOT use the icons under `src-tauri/icons/android/`. As a result the installed
app shows the Tauri default icon instead of the Workspace sparkle.

This script copies the correct, `tauri icon`-generated launcher icons from
`src-tauri/icons/android/` over the generated `res/` tree, including the
adaptive-icon definition (`mipmap-anydpi-v26/ic_launcher.xml`), the per-density
`ic_launcher_background.png`, and the `values/ic_launcher_background.xml` color.
It also removes Tauri's default vector fallbacks (`drawable*/ic_launcher_*.xml`)
so the adaptive PNG layers are authoritative.

Idempotent and safe to run after every `android init`.

Usage: python3 sync-android-icons.py [--icons-dir src-tauri/icons/android]
                                     [--res-dir src-tauri/gen/android/app/src/main/res]
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--icons-dir", default="src-tauri/icons/android")
    parser.add_argument(
        "--res-dir", default="src-tauri/gen/android/app/src/main/res"
    )
    args = parser.parse_args()

    icons = args.icons_dir
    res = args.res_dir
    if not os.path.isdir(icons):
        sys.exit(f"error: icon source dir not found: {icons}")
    if not os.path.isdir(res):
        sys.exit(f"error: generated res dir not found: {res} (run `tauri android init` first)")

    copied = 0
    for root, _dirs, files in os.walk(icons):
        rel = os.path.relpath(root, icons)
        dest_dir = res if rel == "." else os.path.join(res, rel)
        os.makedirs(dest_dir, exist_ok=True)
        for name in files:
            src = os.path.join(root, name)
            dst = os.path.join(dest_dir, name)
            shutil.copy2(src, dst)
            copied += 1

    # Remove Tauri's default vector fallbacks so they can't override the
    # adaptive PNG layers (manifest points at @mipmap/ic_launcher).
    removed = 0
    for sub in ("drawable", "drawable-v24"):
        d = os.path.join(res, sub)
        for name in ("ic_launcher_background.xml", "ic_launcher_foreground.xml"):
            p = os.path.join(d, name)
            if os.path.isfile(p):
                os.remove(p)
                removed += 1

    # Sanity: the adaptive icon and its background layer must exist now.
    needed = [
        os.path.join(res, "mipmap-anydpi-v26", "ic_launcher.xml"),
        os.path.join(res, "mipmap-xxxhdpi", "ic_launcher_background.png"),
        os.path.join(res, "mipmap-xxxhdpi", "ic_launcher_foreground.png"),
    ]
    missing = [p for p in needed if not os.path.isfile(p)]
    if missing:
        sys.exit("error: missing launcher icon(s) after sync:\n  " + "\n  ".join(missing))

    print(f"synced {copied} icon file(s) into {res}; removed {removed} default vector fallback(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
