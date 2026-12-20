# Sing AI — Production Deployment (Oracle Ampere A1)

This guide documents running the backend on an Oracle Cloud Ampere A1 VM (Ubuntu
ARM64) behind nginx with HTTPS, the frontend on Cloudflare Pages, and safe
database backups.

> Do **not** assume an Ubuntu version. Verify the actual release on the VM and
> adapt package names as needed (`lsb_release -a`).

## Architecture

```
Browser
  │ HTTPS
  ▼
Cloudflare Pages ──(API https://alpha.singdevelopments.com)──▶ nginx (TLS term) ──▶ 127.0.0.1:8080 ──▶ sing-ai systemd service
                                                                                                            │
                                                                                                            ▼
                                                                                                    /var/lib/sing-ai/sing-ai.db
```

- Frontend: Cloudflare Pages (React/Vite static build).
- Backend: a single Rust process on the VM, bound to **localhost:8080** only.
- Database: SQLite on the VM's persistent disk (WAL, foreign keys, busy timeout).

## 1. Set up the VM user and directories

```
sudo useradd --system --home /var/lib/sing-ai --shell /usr/sbin/nologin sing-ai
sudo mkdir -p /var/lib/sing-ai /opt/sing-ai
sudo chown -R sing-ai:sing-ai /var/lib/sing-ai
```

## 2. Build the production binary (on the VM, ARM64)

Rust release builds **must** be produced for ARM64. Building on a Windows x86
machine is not representative of the production target.

```
curl https://sh.rustup.rs -sSf | sh -s -- -y --profile minimal
# copy the repo (backend/ + database/ + deployment/) to /opt/sing-ai
cd /opt/sing-ai/backend
cargo build --release --bin sing-ai-backend --bin admin_cli
sudo cp target/release/sing-ai-backend /usr/local/bin/sing-ai-backend
sudo cp target/release/admin_cli       /usr/local/bin/sing-ai-admin
```

Or run `deployment/scripts/deploy.sh` on the VM as root.

## 3. Environment configuration

Create a **root-only** env file loaded by systemd (`EnvironmentFile`):

```
# /etc/sing-ai/env.cfg   (chown root:root, chmod 600)
SING_DATA_DIR=/var/lib/sing-ai
SING_ALLOWED_ORIGINS=https://ai.singdevelopments.com
SING_CREDENTIAL_MASTER_KEY=<64 hex chars, 32 bytes>
SING_SMTP_ENABLED=true
SING_SMTP_HOST=smtp.example.com
SING_SMTP_PORT=587
SING_SMTP_USERNAME=noreply@singdevelopments.com
SING_SMTP_PASSWORD=<secret>
SING_SMTP_FROM="Sing AI <noreply@singdevelopments.com>"
```

> **Production never loads `.env` files.** dotenv is used only for local
> development (`backend/.env`). In production all config — including all secrets
> — must be present in the process environment via this `EnvironmentFile`. The
> backend refuses to start in production if the mandatory
> `SING_CREDENTIAL_MASTER_KEY` is missing.

### Generating and storing the encryption key securely

`SING_CREDENTIAL_MASTER_KEY` is a 256-bit key (32 bytes / 64 hex chars) used for
authenticated encryption (AES-256-GCM) of any stored provider credentials. It is
**not** stored in the database and is **never** committed to the repository.

Generate a fresh key locally (or on the VM) with a cryptographically secure
generator:

```
openssl rand -hex 32
```

Store it:
- **Production**: place it in `/etc/sing-ai/env.cfg` (root-only, `chmod 600`). Do
  not put it in the repo or in `backend/.env`.
- **Backups**: keep an extra copy in your secret manager or an offline vault. If
  the key is lost, previously encrypted credentials cannot be recovered.
- **Rotation**: changing the key means re-encrypting all stored credentials; do
  it deliberately and test on a restored backup first. (Provider credentials are
  not stored in this milestone, so rotation is straightforward until live
  providers are authorized.)

The value is never printed to logs; only its presence/length is validated at
startup (and only length errors, never the value).

## 4. systemd service

Install `deployment/systemd/sing-ai.service`:

```
sudo install -m 0644 deployment/systemd/sing-ai.service /etc/systemd/system/sing-ai.service
sudo systemctl daemon-reload
sudo systemctl enable --now sing-ai
journalctl -u sing-ai -f
```

## 5. nginx

Install `deployment/nginx/sing-ai-nginx.conf` (edit the server_name and cert
paths to match your actual domain/certs). Then:

```
sudo install -m 0644 nginx/sing-ai-nginx.conf /etc/nginx/sites-available/sing-ai
sudo ln -sf /etc/nginx/sites-available/sing-ai /etc/nginx/sites-enabled/sing-ai
sudo nginx -t
sudo systemctl reload nginx
```

The config terminates TLS, proxies to `127.0.0.1:8080`, and disables SSE
buffering with long timeouts.

## 6. Frontend on Cloudflare Pages

```
cd frontend
npm install
npm run build        # outputs dist/
```

In the Cloudflare Pages dashboard:
- Set the build command to `npm run build`, output directory to `dist`.
- Add a **Proxy** (Pages proxy) or a Worker route so `alpha.singdevelopments.com`
  is served by the backend (or point the frontend's API base at
  `https://alpha.singdevelopments.com/api` via an environment variable).

The frontend must reach the API over HTTPS. Update
`SING_ALLOWED_ORIGINS` to the exact frontend origin.

## 7. First administrator

```
sudo -u sing-ai SING_ADMIN_PASSWORD='strong-secret' /usr/local/bin/sing-ai-admin bootstrap-admin --email you@example.com
```

## 8. Backups

SQLite runs in WAL mode, so **copying `.db` alone is not a valid backup**.

Create a consistent snapshot with `VACUUM INTO` via the CLI (or
`deployment/scripts/backup.sh`, which also runs an integrity check and prunes
old backups):

```
SING_DATA_DIR=/var/lib/sing-ai /usr/local/bin/sing-ai-admin backup --out /var/lib/sing-ai/backups/sing-ai-$(date +%F).db
sqlite3 /var/lib/sing-ai/backups/sing-ai-$(date +%F).db "PRAGMA integrity_check;"
```

Add `deployment/scripts/backup.sh` to cron daily. Verify restores regularly.

### Restore

Stop the service first (a live WAL sidecar prevents restore intentionally):

```
sudo systemctl stop sing-ai
SING_DATA_DIR=/var/lib/sing-ai /usr/local/bin/sing-ai-admin restore --input backup.db
sudo systemctl start sing-ai
```

## 9. Compatibility note

Verify the exact Ubuntu version with `lsb_release -a`. The instructions above
use systemd, nginx, and `sqlite3` — standard packages on modern Ubuntu. If the
VM runs an older release, adjust (`apt` vs newer package names) accordingly.
Confirm `uname -m` is `aarch64` before building.

## Audit update deployment order

Deploy the backend with `GET /api/auth/session` before deploying the updated web
bundle or distributing Workspace. The endpoint returns 204 for anonymous users
and 200 for authenticated users, with `Cache-Control: no-store`. `/api/auth/me`
continues to require authentication.

Cloudflare Pages must publish the generated `dist/_headers` file. The web CSP is
now supplied by that HTTP header, rather than a duplicate HTML meta tag. Trusted
Types is report-only until artifact and Pyodide compatibility is complete; the
existing enforcing CSP remains active. The HSTS header includes a two-year
max-age, includeSubDomains, and preload eligibility; this does not submit the
host to a browser preload list.

The Lighthouse cache, legacy-JavaScript, and limited-availability warnings for
`static.cloudflareinsights.com/beacon.min.js` belong to Cloudflare Web Analytics.
Disable automatic Web Analytics injection for this Pages site if removing those
warnings is preferred over collecting analytics; application source cannot
change the third-party script or its cache lifetime. Re-run mobile and desktop
Lighthouse on the deployed site after updating it.
