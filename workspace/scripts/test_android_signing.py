"""Regression tests for environment-only Android signing configuration."""
import base64
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("android-signing.py")
TEMPLATE = '''android {
    buildTypes {
        getByName("release") {
            isMinifyEnabled = true
        }
    }
}
'''


class SigningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Exercise real keytool verification, not a mock or a production key.
        cls.fixture_dir = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.fixture_dir.cleanup)
        store = Path(cls.fixture_dir.name) / "fixture.jks"
        env = dict(os.environ, ANDROID_TEST_STORE_PASSWORD="private-store-password",
                   ANDROID_TEST_KEY_PASSWORD="private-key-password")
        result = subprocess.run(
            ["keytool", "-genkeypair", "-keystore", str(store), "-storetype", "JKS",
             "-storepass:env", "ANDROID_TEST_STORE_PASSWORD",
             "-keypass:env", "ANDROID_TEST_KEY_PASSWORD", "-alias", "test-alias",
             "-dname", "CN=Signing Regression Test", "-keyalg", "RSA", "-validity", "1"],
            env=env, capture_output=True, text=True,
        )
        if result.returncode:
            raise RuntimeError("Could not generate signing test fixture")
        cls.keystore_bytes = store.read_bytes()

    def run_script(self, root, source=TEMPLATE, **updates):
        app = root / "app"
        app.mkdir(exist_ok=True)
        gradle = app / "build.gradle.kts"
        gradle.write_text(source, encoding="utf-8")
        env = dict(os.environ, ANDROID_KEYSTORE_BASE64=base64.b64encode(self.keystore_bytes).decode(),
                   ANDROID_KEY_ALIAS="test-alias", ANDROID_KEY_PASSWORD="private-key-password",
                   ANDROID_KEYSTORE_PASSWORD="private-store-password")
        env.update(updates)
        result = subprocess.run([sys.executable, str(SCRIPT), "--gen-dir", str(root)],
                                env=env, capture_output=True, text=True)
        return result, gradle.read_text(encoding="utf-8")

    def test_passwords_never_written_and_rerun_is_idempotent(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            result, source = self.run_script(root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((root / "workspace-release.keystore").read_bytes(), self.keystore_bytes)
            self.assertFalse((root / "keystore.properties").exists())
            self.assertIn('providers.environmentVariable("ANDROID_KEY_PASSWORD")', source)
            self.assertIn('.orElse(providers.environmentVariable("ANDROID_KEY_PASSWORD"))', source)
            self.assertNotIn("private-key-password", source)
            self.assertNotIn("private-store-password", source)
            result, repeated = self.run_script(root, source)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(repeated, source)

    def test_empty_store_password_falls_back_to_key_password(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            result, source = self.run_script(
                root, ANDROID_KEYSTORE_PASSWORD="", ANDROID_KEY_PASSWORD="private-store-password",
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('.map { it.ifEmpty {', source)
            self.assertNotIn("private-store-password", source)

    def test_wrong_password_or_alias_fails_before_gradle_is_modified(self):
        for updates in ({"ANDROID_KEYSTORE_PASSWORD": "incorrect-password"},
                        {"ANDROID_KEY_ALIAS": "missing-alias"}):
            with self.subTest(updates=list(updates)), tempfile.TemporaryDirectory() as directory:
                result, source = self.run_script(Path(directory), **updates)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("keystore preflight failed", result.stderr)
                self.assertEqual(source, TEMPLATE)
                self.assertNotIn("incorrect-password", result.stderr)

    def test_upgrades_previous_environment_config(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            result, source = self.run_script(root)
            self.assertEqual(result.returncode, 0, result.stderr)
            previous = source.replace(
                '                .map { it.ifEmpty { providers.environmentVariable("ANDROID_KEY_PASSWORD").get() } }\n',
                "",
            )
            result, updated = self.run_script(root, previous)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(updated, source)

    def test_migrates_legacy_properties_config(self):
        legacy = '''android {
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
    buildTypes {
        getByName("release") {
            signingConfig = signingConfigs.getByName("release")
        }
    }
}
'''
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "keystore.properties").write_text("keyPassword=legacy-secret", encoding="utf-8")
            result, source = self.run_script(root, legacy)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn("keystoreProps", source)
            self.assertFalse((root / "keystore.properties").exists())
            self.assertEqual(source.count('create("release")'), 1)
            self.assertEqual(source.count("{"), source.count("}"))

    def test_invalid_template_or_missing_password_does_not_write_keystore(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            result, _ = self.run_script(root, "// invalid template")
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((root / "workspace-release.keystore").exists())
            result, _ = self.run_script(root, ANDROID_KEY_PASSWORD="")
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((root / "workspace-release.keystore").exists())


if __name__ == "__main__":
    unittest.main()
