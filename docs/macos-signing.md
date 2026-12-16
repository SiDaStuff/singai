# macOS release signing

Workspace's macOS downloads are built by `.github/workflows/cargo-build.yml`.
Apple Silicon uses the `aarch64-apple-darwin` target, which includes M1 Macs.

Published releases require Developer ID signing and Apple notarization. Ordinary
CI builds use an ad-hoc signature when Apple credentials are unavailable; these
artifacts are for testing and are not equivalent to notarized release downloads.

Configure these repository secrets in GitHub Actions before publishing:

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64-encoded PKCS#12 (`.p12`) export of a **Developer ID Application** certificate and its private key |
| `APPLE_CERTIFICATE_PASSWORD` | Password used to encrypt that `.p12` export |
| `APPLE_SIGNING_IDENTITY` | Certificate identity, for example `Developer ID Application: Company Name (TEAMID)` |
| `APPLE_ID` | Apple account used for notarization |
| `APPLE_PASSWORD` | App-specific password for that Apple account |
| `APPLE_TEAM_ID` | Apple Developer team ID |

The workflow imports the certificate through Tauri, signs the app and disk image,
and submits the app for notarization. It verifies the final app with `codesign`.
For published releases it also checks the stapled notarization ticket and runs
Gatekeeper's `spctl` assessment. Missing credentials, a bad signature, or an
invalid notarization ticket fails the macOS job and prevents release publishing.

An older download that says the app is damaged needs a replacement build. Changing
the workflow does not repair previously published installers. Rebuild the release
after configuring the secrets, then install and launch the new ARM64 download on
an M1 Mac with Gatekeeper enabled before announcing the release.

See [Tauri's macOS signing guide](https://v2.tauri.app/distribute/sign/macos/)
for certificate export and Apple account setup.
