#!/usr/bin/env python3
"""Inject Android release signing into the Tauri-generated Gradle project.

`tauri android init` regenerates `src-tauri/gen/android/` on every CI run and its
`app/build.gradle.kts` has NO signing config, so `tauri android build` emits an
UNSIGNED release APK — which Android refuses to install ("App not installed as
package appears to be invalid"). This script:

  1. decodes the base64 keystore into `gen/android/workspace-release.keystore`;
  2. reads signing passwords from the Gradle process environment (never disk); and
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
import subprocess
import sys

SIGNING_BLOCK = """android {
    signingConfigs {
        create("release") {
            storeFile = rootProject.file("workspace-release.keystore")
            storePassword = providers.environmentVariable("ANDROID_KEYSTORE_PASSWORD")
                .map { it.ifEmpty { providers.environmentVariable("ANDROID_KEY_PASSWORD").get() } }
                .orElse(providers.environmentVariable("ANDROID_KEY_PASSWORD")).get()
            keyAlias = providers.environmentVariable("ANDROID_KEY_ALIAS").get()
            keyPassword = providers.environmentVariable("ANDROID_KEY_PASSWORD").get()
        }
    }
"""

def require_env(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        sys.exit(f"error: {name} is required to sign the Android release build")
    return value


def verify_keystore(keystore_path: str) -> None:
    """Check the store password and alias without logging or persisting secrets."""
    env = os.environ.copy()
    env["ANDROID_KEYSTORE_PASSWORD"] = (
        env.get("ANDROID_KEYSTORE_PASSWORD") or require_env("ANDROID_KEY_PASSWORD")
    )
    try:
        result = subprocess.run(
            ["keytool", "-list", "-keystore", keystore_path,
             "-storepass:env", "ANDROID_KEYSTORE_PASSWORD",
             "-alias", require_env("ANDROID_KEY_ALIAS")],
            env=env, capture_output=True, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        sys.exit("error: keystore preflight could not run; install Java/keytool and retry")
    if result.returncode:
        # Do not echo tool output: aliases and provider diagnostics can contain
        # sensitive data. Never try other passwords or replace the signing key.
        sys.exit(
            "error: keystore preflight failed; check ANDROID_KEYSTORE_BASE64, "
            "ANDROID_KEY_ALIAS and ANDROID_KEYSTORE_PASSWORD (falls back to "
            "ANDROID_KEY_PASSWORD when unset or empty). Keep the existing release key."
        )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--gen-dir", default="src-tauri/gen/android")
    args = parser.parse_args()

    gen = args.gen_dir
    app_kts = os.path.join(gen, "app", "build.gradle.kts")
    if not os.path.isfile(app_kts):
        sys.exit(f"error: {app_kts} not found (run `tauri android init` first)")

    require_env("ANDROID_KEY_ALIAS")
    require_env("ANDROID_KEY_PASSWORD")
    keystore_b64 = require_env("ANDROID_KEYSTORE_BASE64")

    # Validate and patch Gradle before creating a private key file.
    with open(app_kts, encoding="utf-8") as fh:
        src = fh.read()
    configured = "signingConfigs" in src and "signingConfig = signingConfigs" in src
    if configured:
        # Migrate only our legacy properties-based block. Preserve custom signing
        # configurations by failing closed instead of silently replacing them.
        legacy_start = src.find(SIGNING_BLOCK.splitlines()[0] + "\n    signingConfigs {")
        legacy_end = src.find("\n    }", legacy_start)
        if "keystorePropsFile" in src and legacy_start >= 0 and legacy_end >= 0:
            src = src[:legacy_start] + SIGNING_BLOCK.rstrip("\n") + src[legacy_end + len("\n    }"):]
        elif SIGNING_BLOCK.replace(
            '                .map { it.ifEmpty { providers.environmentVariable("ANDROID_KEY_PASSWORD").get() } }\n',
            "",
        ).strip() in src:
            old_block = SIGNING_BLOCK.replace(
                '                .map { it.ifEmpty { providers.environmentVariable("ANDROID_KEY_PASSWORD").get() } }\n',
                "",
            ).strip()
            src = src.replace(old_block, SIGNING_BLOCK.strip(), 1)
        elif SIGNING_BLOCK.strip() not in src:
            sys.exit("error: unrecognized signing config; migrate it to environment-based signing")
    else:
        if not re.search(r"^android \{", src, re.M):
            sys.exit("error: could not find `android {` in app/build.gradle.kts")
        if not re.search(r'getByName\("release"\)\s*\{', src):
            sys.exit('error: could not find getByName("release") build type')
        src = re.sub(r"^android \{", lambda _: SIGNING_BLOCK.rstrip("\n"), src, count=1, flags=re.M)
        src = re.sub(
            r'(getByName\("release"\)\s*\{)',
            r'\1\n            signingConfig = signingConfigs.getByName("release")',
            src,
            count=1,
        )

    try:
        keystore_bytes = base64.b64decode(keystore_b64, validate=True)
    except Exception as exc:
        sys.exit(f"error: ANDROID_KEYSTORE_BASE64 is not valid base64: {exc}")
    if not keystore_bytes:
        sys.exit("error: decoded keystore is empty")

    # The encrypted keystore is needed by Gradle; restrict it to the build user.
    # The CI runner must also use a private workspace/ACL on Windows.
    keystore_path = os.path.join(gen, "workspace-release.keystore")
    fd = os.open(keystore_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as fh:
        os.chmod(keystore_path, 0o600)
        fh.write(keystore_bytes)

    verify_keystore(keystore_path)

    # Remove clear-text properties left by older versions of this script.
    props_path = os.path.join(gen, "keystore.properties")
    if os.path.isfile(props_path):
        os.remove(props_path)
    with open(app_kts, "w", encoding="utf-8") as fh:
        fh.write(src)

    print(f"configured environment-based release signing in {app_kts}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
