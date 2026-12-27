#!/usr/bin/env python3
"""Configure Tauri's generated Gradle project for direct APKs or Play bundles."""

import argparse
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gen-dir", type=Path, default=Path("src-tauri/gen/android"))
    parser.add_argument("--play", action="store_true", help="Force the Play-only updater")
    args = parser.parse_args()
    app = args.gen_dir / "app"
    gradle = app / "build.gradle.kts"
    original = gradle.read_text(encoding="utf-8")
    marker = "// Workspace Android updates"
    # App bundles must never contain the APK installer or its permission, even
    # when a developer runs 'bundle' without preparing a Play build first.
    play = '''gradle.startParameter.taskNames.any {
    it.substringAfterLast(':').startsWith("bundle", ignoreCase = true)
}'''
    block = '''// Workspace Android updates
val workspacePlayBuild = PLAY_ONLY
android.sourceSets {
    val updater = "../../../android-updater"
    val channel = if (workspacePlayBuild) "play" else "apk"
    getByName("main").java.srcDirs("$updater/common", "$updater/$channel")
    if (!workspacePlayBuild) {
        for (name in listOf("debug", "release")) {
            getByName(name).manifest.srcFile("$updater/apk/AndroidManifest.xml")
        }
    }
}
dependencies {
    implementation("com.google.android.play:app-update:2.1.0")
}
// End Workspace Android updates'''.replace("PLAY_ONLY", "true" if args.play else play)
    if marker in original:
        start = original.index(marker)
        end_marker = "// End Workspace Android updates"
        end = original.index(end_marker, start) + len(end_marker)
        updated = original[:start] + block + original[end:]
    else:
        updated = original.rstrip() + "\n\n" + block + "\n"
    manifest = (app / "src/main/AndroidManifest.xml").read_text(encoding="utf-8")
    if "REQUEST_INSTALL_PACKAGES" in manifest:
        raise SystemExit("The shared Android manifest must not contain installer permissions.")
    if updated != original:
        gradle.write_text(updated, encoding="utf-8")
    print("Prepared Workspace updater for", "Play" if args.play else "APK and bundle builds")


if __name__ == "__main__":
    main()
