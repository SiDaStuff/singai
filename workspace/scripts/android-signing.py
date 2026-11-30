#!/usr/bin/env python3
"""Inject Android release signing into the Tauri-generated Gradle project.

`tauri android init` regenerates `src-tauri/gen/android/` on every CI run and its
`app/build.gradle.kts` has NO signing config, so `tauri android build` emits an
UNSIGNED release APK — which Android refuses to install ("App not installed as
package appears to be invalid"). This script:

  1. decodes the base64 keystore into `gen/android/workspace-release.keystore`;
  2. writes `gen/android/keystore.properties`; and
  3. inserts a `signingConfigs { create("release") { ... } }` block plus
     `signingConfig = signingConfigs.getByName("release")` into the release
     build type of `app/build.gradle.kts`.

It is idempotent and fails loudly if the expected anchors are missing, so a
template change can never silently produce an unsigned APK again.

Required environment variables:
  ANDROID_KEYSTORE_BASE64   base64 of the .keystore file
  ANDROID_KEY_ALIAS         key alias inside the keystore
  ANDROID_KEY_PASSWORD      password for the key
  ANDROID_KEYSTORE_PASSWORD password for the keystore (defaults to the key password)

Usage: python3 android-signing.py [--gen-dir src-tauri/gen/android]
"""

from __future__ import annotations

import argparse
import base64
import os
import re
import sys

SIGNING_BLOCK = """android {
    signingConfigs {
        create("release") {
            val keystorePropsFile = rootProject.file("keystore.properties")
            val keystoreProps = Properties()
            if (keystorePropsFile.exists()) {
                keystorePropsFile.inputStream().use { keystoreProps.load(it) }
            }
            storeFile = file(keystoreProps.getProperty("storeFile"))
            storePassword = keystoreProps.getProperty("storePassword")
            keyAlias = keystoreProps.getProperty("keyAlias")
            keyPassword = keystoreProps.getProperty("keyPassword")
        }
    }
"""

# The generated script already imports java.util.Properties, but keep the
# injection self-sufficient: if that import is ever dropped, add it.
PROPERTIES_IMPORT = "import java.util.Properties\n"


def require_env(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        sys.exit(f"error: {name} is required to sign the Android release build")
    return value


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--gen-dir", default="src-tauri/gen/android")
    args = parser.parse_args()

    gen = args.gen_dir
    app_kts = os.path.join(gen, "app", "build.gradle.kts")
    if not os.path.isfile(app_kts):
        sys.exit(f"error: {app_kts} not found (run `tauri android init` first)")

    alias = require_env("ANDROID_KEY_ALIAS")
    key_password = require_env("ANDROID_KEY_PASSWORD")
    store_password = os.environ.get("ANDROID_KEYSTORE_PASSWORD") or key_password
    keystore_b64 = require_env("ANDROID_KEYSTORE_BASE64")

    # 1) Decode the keystore.
    try:
        keystore_bytes = base64.b64decode(keystore_b64, validate=True)
    except Exception as exc:  # noqa: BLE001 - surface any decode failure clearly
        sys.exit(f"error: ANDROID_KEYSTORE_BASE64 is not valid base64: {exc}")
    if not keystore_bytes:
        sys.exit("error: decoded keystore is empty")

    keystore_path = os.path.join(gen, "workspace-release.keystore")
    with open(keystore_path, "wb") as fh:
        fh.write(keystore_bytes)

    # 2) Write keystore.properties (storeFile is relative to the app/ module).
    props_path = os.path.join(gen, "keystore.properties")
    with open(props_path, "w", encoding="utf-8") as fh:
        fh.write(
            "storeFile=../workspace-release.keystore\n"
            f"storePassword={store_password}\n"
            f"keyAlias={alias}\n"
            f"keyPassword={key_password}\n"
        )

    # 3) Patch app/build.gradle.kts.
    src = open(app_kts, encoding="utf-8").read()
    if "signingConfigs" in src and "signingConfig = signingConfigs" in src:
        print("signing already configured; nothing to do")
        return 0

    if not re.search(r"^android \{", src, re.M):
        sys.exit("error: could not find `android {` in app/build.gradle.kts")

    # `Properties` must be imported; the generated template imports it, but add
    # it if a future template drops the import (else `Properties()` is unresolved).
    if not re.search(r"^import java\.util\.Properties$", src, re.M):
        src = PROPERTIES_IMPORT + src

    src = re.sub(r"^android \{", SIGNING_BLOCK, src, count=1, flags=re.M)

    if not re.search(r'getByName\("release"\)', src):
        sys.exit('error: could not find getByName("release") build type')
    src = re.sub(
        r'(getByName\("release"\)\s*\{)',
        r'\1\n            signingConfig = signingConfigs.getByName("release")',
        src,
        count=1,
    )

    with open(app_kts, "w", encoding="utf-8") as fh:
        fh.write(src)

    print(f"injected release signingConfig into {app_kts}")
    print(f"keystore: {keystore_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
