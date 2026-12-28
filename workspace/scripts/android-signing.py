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

Optional: ANDROID_RELEASE_CERT_SHA256 pins the expected release certificate.
Usage: python3 android-signing.py [--legacy-properties] [--gen-dir src-tauri/gen/android]
"""

from __future__ import annotations

import argparse
import base64
import os
import re
import subprocess
import sys
import tempfile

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

# Preserve the input semantics of the 0.1.5 properties file without writing it.
# Keep in sync with AndroidSigningCheck.value(). New stores use literal values.
PROPERTIES_BLOCK = r"""android {
    signingConfigs {
        create("release") {
            fun signingValue(raw: String): String = Properties().apply {
                load("value=$raw\n".byteInputStream())
            }.getProperty("value")
            val key = providers.environmentVariable("ANDROID_KEY_PASSWORD").get()
            val store = providers.environmentVariable("ANDROID_KEYSTORE_PASSWORD").orNull
            storeFile = rootProject.file("workspace-release.keystore")
            storePassword = signingValue(if (store.isNullOrEmpty()) key else store)
            keyAlias = signingValue(providers.environmentVariable("ANDROID_KEY_ALIAS").get())
            keyPassword = signingValue(key)
        }
    }
"""


def require_env(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        sys.exit(f"error: {name} is required to sign the Android release build")
    return value


def verify_keystore(keystore_path: str, legacy: bool) -> None:
    """Run the JDK check without exposing provider messages, aliases or passwords."""
    checker = os.path.join(os.path.dirname(__file__), "AndroidSigningCheck.java")
    try:
        result = subprocess.run(
            ["java", checker, keystore_path, "properties" if legacy else "literal"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        sys.exit("error: keystore preflight could not run. Check JDK 17 or newer.")
    if result.returncode:
        store_secret = ("ANDROID_KEYSTORE_PASSWORD" if os.environ.get("ANDROID_KEYSTORE_PASSWORD")
                        else "ANDROID_KEY_PASSWORD (store password fallback)")
        reason = {
            10: "Invalid or empty signing value after parsing.",
            11: f"Could not open ANDROID_KEYSTORE_BASE64 with {store_secret}.",
            12: "ANDROID_KEY_ALIAS does not identify a signing key in this keystore.",
            13: "Could not unlock the signing key with ANDROID_KEY_PASSWORD.",
            14: "The selected certificate does not match the existing Workspace release.",
        }.get(result.returncode, "Could not run AndroidSigningCheck.java. Check JDK 17 or newer.")
        sys.exit(f"error: keystore preflight failed. {reason} Keep the existing release key.")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--gen-dir", default="src-tauri/gen/android")
    parser.add_argument("--legacy-properties", action="store_true",
                        help="Use the Java Properties format of existing Workspace release secrets")
    args = parser.parse_args()
    block = PROPERTIES_BLOCK if args.legacy_properties else SIGNING_BLOCK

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
            src = src[:legacy_start] + block.rstrip("\n") + src[legacy_end + len("\n    }"):]
        else:
            previous = SIGNING_BLOCK.replace(
                '                .map { it.ifEmpty { providers.environmentVariable("ANDROID_KEY_PASSWORD").get() } }\n',
                "",
            )
            for known in (previous, SIGNING_BLOCK, PROPERTIES_BLOCK):
                if known.strip() in src:
                    src = src.replace(known.strip(), block.strip(), 1)
                    break
            else:
                sys.exit("error: unrecognized signing config; migrate it to environment-based signing")
    else:
        if not re.search(r"^android \{", src, re.M):
            sys.exit("error: could not find `android {` in app/build.gradle.kts")
        if not re.search(r'getByName\("release"\)\s*\{', src):
            sys.exit('error: could not find getByName("release") build type')
        src = re.sub(r"^android \{", lambda _: block.rstrip("\n"), src, count=1, flags=re.M)
        src = re.sub(
            r'(getByName\("release"\)\s*\{)',
            r'\1\n            signingConfig = signingConfigs.getByName("release")',
            src,
            count=1,
        )

    if args.legacy_properties and not re.search(r"^import java\.util\.Properties$", src, re.M):
        src = "import java.util.Properties\n" + src

    try:
        keystore_bytes = base64.b64decode(keystore_b64, validate=True)
    except Exception as exc:
        sys.exit(f"error: ANDROID_KEYSTORE_BASE64 is not valid base64: {exc}")
    if not keystore_bytes:
        sys.exit("error: decoded keystore is empty")

    # The encrypted keystore is needed by Gradle; restrict it to the build user.
    # The CI runner must also use a private workspace/ACL on Windows.
    keystore_path = os.path.join(gen, "workspace-release.keystore")
    # Stage privately. A failed preflight must not overwrite a good local store.
    with tempfile.TemporaryDirectory(dir=gen) as staging:
        candidate = os.path.join(staging, "candidate.keystore")
        with open(candidate, "xb") as fh:
            os.chmod(candidate, 0o600)
            fh.write(keystore_bytes)
        verify_keystore(candidate, args.legacy_properties)
        os.replace(candidate, keystore_path)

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
