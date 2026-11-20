#!/usr/bin/env bash
# Sing AI — deploy helper for the ARM64 backend binary (Oracle Ampere A1).
#
# Build the release binary on the target (or cross-compile), then install it.
# ARM64 is required; a Windows x86 build is NOT representative of production.
#
# On the target:
#   1. Install Rust:
#        curl https://sh.rustup.rs -sSf | sh -s -- -y --profile minimal
#   2. Copy the repo (or just backend/) to the server.
#   3. Run this script as root.

set -euo pipefail

APP_USER="${APP_USER:-sing-ai}"
APP_DIR="${APP_DIR:-/opt/sing-ai}"
DATA_DIR="${DATA_DIR:-/var/lib/sing-ai}"
REPO_DIR="$(cd "$(dirname "$0")/../../../backend" && pwd)"

if [ "$(uname -m)" != "aarch64" ] && [ "$(uname -m)" != "arm64" ]; then
  echo "WARNING: not running on ARM64. This script assumes Oracle Ampere A1 (ARM64)."
  echo "A release built here may not match the production target. Build on the VM."
fi

# 1. Build release binary (native ARM64).
cargo build --release --manifest-path "${REPO_DIR}/Cargo.toml" --bin sing-ai-backend --bin admin_cli
cp -f "${REPO_DIR}/target/release/sing-ai-backend" /usr/local/bin/sing-ai-backend
cp -f "${REPO_DIR}/target/release/admin_cli"       /usr/local/bin/sing-ai-admin

# 2. System user + directories.
id -u "${APP_USER}" 2>/dev/null || useradd --system --home "${DATA_DIR}" --shell /usr/sbin/nologin "${APP_USER}"
install -d -o "${APP_USER}" -g "${APP_USER}" "${APP_DIR}"
install -d -o "${APP_USER}" -g "${APP_USER}" "${DATA_DIR}"

# 3. systemd unit.
install -m 0644 /opt/sing-ai/deployment/systemd/sing-ai.service /etc/systemd/system/sing-ai.service
systemctl daemon-reload
systemctl enable sing-ai

echo "Install complete. Remaining manual steps:"
echo "  * Install/verify nginx config (deployment/nginx/sing-ai-nginx.conf)"
echo "  * Provision /etc/sing-ai/env.cfg (root-only, chmod 600) with SING_CREDENTIAL_MASTER_KEY and SMTP creds"
echo "  * Generate the master key with:  openssl rand -hex 32"
echo "  * Bootstrap the first admin (reads SING_ADMIN_EMAIL/SING_ADMIN_PASSWORD):"
echo "      SING_ADMIN_EMAIL=you@example.com SING_ADMIN_PASSWORD=... sing-ai-admin bootstrap-admin"
echo "  * Start:  systemctl start sing-ai"