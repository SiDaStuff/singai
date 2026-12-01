# Sing AI — Secure Backend Setup (quick start)

A short, practical checklist for standing up the Rust/Axum backend safely.
For the full walkthrough (build steps, Oracle Ampere A1 specifics), see
[`docs/deployment.md`](deployment.md). This doc is the security-first summary.

> **The one rule that matters:** secrets live in the **process environment**, never
> in the repo. Production does **not** load `.env`. Config is read from a
> root-only `EnvironmentFile` via systemd.

---

## Mental model (what we protect)

```
Browser / desktop
   │   HTTPS
   ▼
nginx (TLS, rate-limit) ──▶ 127.0.0.1:8080 ──▶ sing-ai systemd service
                                                    │
                                                    ▼   SQLite, WAL mode
                                            /var/lib/sing-ai/sing-ai.db
```

- The backend listens only on **localhost**:8080. Nothing public can reach it
  directly — only nginx can, over the loopback.
- Provider API keys and the master key are encrypted at rest (AES-256-GCM) with
  `SING_CREDENTIAL_MASTER_KEY` (32 bytes / 64 hex chars). It is never stored in
  the DB and never committed.

---

## 1. Firewall first — expose only 80/443

```
sudo ufw default deny incoming
sudo ufw allow 22/tcp        # SSH — or limit it: `sudo ufw limit 22/tcp`
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status verbose      # confirm 8080 is NOT open
```

Do **not** open port 8080. The backend is loopback-only.

## 2. Run as an unprivileged, login-less user

```
sudo useradd --system --home /var/lib/sing-ai --shell /usr/sbin/nologin sing-ai
sudo mkdir -p /var/lib/sing-ai /opt/sing-ai
sudo chown -R sing-ai:sing-ai /var/lib/sing-ai
```

## 3. Secrets — the only secret store is `/etc/sing-ai/env.cfg`

Generate a fresh master key per environment (never reuse a dev key in prod):

```
openssl rand -hex 32
```

Create the root-only env file:

```
sudo mkdir -p /etc/sing-ai
# /etc/sing-ai/env.cfg  (chmod 600, owned by root)
SING_DATA_DIR=/var/lib/sing-ai
SING_ALLOWED_ORIGINS=https://singai.singdevelopments.com
SING_CREDENTIAL_MASTER_KEY=<64 hex chars — the 32-byte encryption key>
SING_SMTP_ENABLED=true
SING_SMTP_HOST=smtp.example.com
SING_SMTP_PORT=587
SING_SMTP_USERNAME=noreply@singdevelopments.com
SING_SMTP_PASSWORD=<smtp password>
SING_SMTP_FROM="Sing AI <noreply@singdevelopments.com>"
```

```
sudo chown root:root /etc/sing-ai/env.cfg
sudo chmod 600 /etc/sing-ai/env.cfg
```

Back up the master key to your secret manager / offline vault now. If it's lost,
already-encrypted provider credentials can't be recovered.

## 4. systemd service with hardening

Install `deployment/systemd/sing-ai.service`:

```
sudo install -m 0644 deployment/systemd/sing-ai.service /etc/systemd/system/sing-ai.service
sudo systemctl daemon-reload
sudo systemctl enable --now sing-ai
journalctl -u sing-ai -f
```

The supplied unit already hardens the process: **no new privileges**, private
`/tmp`, read-only root, home protected, writes allowed only under
`/var/lib/sing-ai`.

Verify it (you want `Active: active (running)` and no crashes):

```
systemctl status sing-ai
journalctl -u sing-ai -e --no-pager
```

## 5. nginx — TLS, headers, rate limits

```
sudo apt update && sudo apt install -y nginx certbot python3-certbot-nginx
sudo certbot --nginx -d alpha.singdevelopments.com
sudo install -m 0644 deployment/nginx/sing-ai-nginx.conf /etc/nginx/sites-available/sing-ai
sudo ln -sf /etc/nginx/sites-available/sing-ai /etc/nginx/sites-enabled/sing-ai
sudo nginx -t && sudo systemctl reload nginx
```

The shipped nginx config gives you, out of the box:

- **TLS 1.2/1.3 only**, strong ciphers, HSTS (1 year).
- **Security headers:** `default-src 'none'` CSP, `X-Frame-Options: DENY`,
  `nosniff`, `no-referrer`.
- **Rate limiting:** auth endpoints at 10 req/min per IP (brute-force
  protection), general API at 30 req/s.
- SSE proxying without buffering (needed for streaming chat).
- Body-size caps consistent with the backend's `SING_MAX_BODY_BYTES`.

## 6. Create the first administrator

```
sudo -u sing-ai SING_ADMIN_PASSWORD='<strong-secret>' \
  /usr/local/bin/sing-ai-admin bootstrap-admin --email you@example.com
```

Pick a long random password; store it in your password manager. Do not reuse it.

## 7. Backups (WAL-safe)

SQLite in WAL mode means you cannot just copy the `.db` file. Snapshot with
`VACUUM INTO`, and verify integrity:

```
SING_DATA_DIR=/var/lib/sing-ai /usr/local/bin/sing-ai-admin backup \
  --out /var/lib/sing-ai/backups/sing-ai-$(date +%F).db
sqlite3 /var/lib/sing-ai/backups/*.db "PRAGMA integrity_check;"
```

Wire `deployment/scripts/backup.sh` into cron (daily). **Test a restore at least
once** — a backup you've never restored is a hope, not a plan:

```
sudo systemctl stop sing-ai
SING_DATA_DIR=/var/lib/sing-ai /usr/local/bin/sing-ai-admin restore --input backup.db
sudo systemctl start sing-ai
```

Restore is intentionally refused while the service is live.

---

## Security checklist (fast verification)

| Item | Where | Check |
|------|-------|-------|
| Backend loopback-only | firewall / systemd | `ss -tlnp` → 8080 bound to `127.0.0.1`, and **no** `ufw` rule for 8080 |
| No secrets in repo | git | `git status` clean of `.env`, `key*.pem`, `*.keystore`, `/etc/sing-ai/env.cfg` |
| Env file locked down | filesystem | `/etc/sing-ai/env.cfg` owned root, perms `600` |
| Master key present | startup | backend refuses to start without `SING_CREDENTIAL_MASTER_KEY` |
| Unprivileged process | systemd | service `User=sing-ai`, hardening flags set |
| TLS + headers live | curl | `curl -sI https://alpha.singdevelopments.com | grep -iE 'strict-transport|x-frame|content-security'` |
| Brute-force rate limit | nginx log | auth 429s appear under repeated attempts |
| Backups recent & restorable | cron | most recent `backups/*.db` from today, integrity check passes |

## Never do

- **Never** run the dev server (`backend/.env`, dotenv) in production.
- **Never** commit `.env`, the master key, SMTP password, or any keystore.
- **Never** expose 8080 to the internet.
- **Never** reuse the same `SING_CREDENTIAL_MASTER_KEY` dev↔prod, or across
  different Sing AI instances.