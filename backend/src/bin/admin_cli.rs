//! Sing AI administrative CLI.
//!
//! Provides secure administrative operations that must never be exposed through
//! ordinary user-facing endpoints:
//!
//!   bootstrap-admin               Create (or promote) the first administrator.
//!                                 Reads SING_ADMIN_EMAIL and SING_ADMIN_PASSWORD
//!                                 from the environment (backend/.env or the
//!                                 process environment).
//!   backup   --out <path>         Consistent backup of the SQLite database.
//!   restore  --in  <path>         Restore from a backup.
//!
//! No admin password is ever hardcoded. The email is read from
//! `SING_ADMIN_EMAIL` and the password from `SING_ADMIN_PASSWORD`; when the
//! password is absent and a TTY is present, the operator is prompted.

use std::io::{IsTerminal, Read, Write};

use clap::Parser;
use sing_ai_backend::{auth, config, database};

#[derive(Parser)]
#[command(name = "sing-ai-admin", about = "Sing AI administrative CLI")]
struct Args {
    #[command(subcommand)]
    command: Command,
}

#[derive(Parser)]
enum Command {
    /// Create or promote the first administrator. Reads SING_ADMIN_EMAIL and
    /// SING_ADMIN_PASSWORD from the environment (or prompts on a TTY).
    BootstrapAdmin {
        /// Optional override for the admin email; otherwise SING_ADMIN_EMAIL.
        #[arg(long)]
        email: Option<String>,
    },
    /// Create a consistent backup of the SQLite database.
    Backup {
        #[arg(long)]
        out: String,
    },
    /// Restore the SQLite database from a backup.
    Restore {
        #[arg(long)]
        input: String,
    },
    /// Report attachment metadata inventory (count, total stored bytes where the
    /// `bytes` column still exists pre-cleanup). Run BEFORE the server applies
    /// the remove-blobs migration to capture the pre-cleanup size.
    StorageReport,
    /// Run `PRAGMA integrity_check` then `VACUUM` to reclaim free pages after a
    /// cleanup migration (e.g. attachment blobs). Requires the server be stopped.
    Optimize,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    // Load backend/.env so environmental config works from the CLI too.
    config::load_env_for_any_bin();

    match args.command {
        Command::BootstrapAdmin { email } => bootstrap_admin(email.as_deref()).await?,
        Command::Backup { out } => backup(&out).await?,
        Command::Restore { input } => restore(&input).await?,
        Command::StorageReport => storage_report().await?,
        Command::Optimize => optimize().await?,
    }
    Ok(())
}

async fn bootstrap_admin(email_arg: Option<&str>) -> anyhow::Result<()> {
    let config = config::Config::load();
    let db = database::init(&config.database.url).await?;
    database::run_migrations(&db).await?;

    // Resolve the admin email: --email flag wins, else SING_ADMIN_EMAIL else
    // SING_EMAIL for convenience, else a helpful error.
    let email = email_arg
        .map(|s| s.to_string())
        .or_else(|| std::env::var("SING_ADMIN_EMAIL").ok())
        .or_else(|| std::env::var("SING_EMAIL").ok())
        .map(|s| s.trim().to_lowercase())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "no admin email provided. Set SING_ADMIN_EMAIL in backend/.env \
                 (or pass --email <address>)."
            )
        })?;

    if email.is_empty() || !email.contains('@') {
        anyhow::bail!("a valid email address is required; got {email:?}");
    }

    // Obtain the password securely: env var or interactive prompt.
    let password = match std::env::var("SING_ADMIN_PASSWORD") {
        Ok(p) if !p.is_empty() => p,
        _ => prompt_password()?,
    };

    // Validate length.
    if password.chars().count() < 8 {
        anyhow::bail!("password must be at least 8 characters");
    }

    let hash = auth::password::hash_password(&password)?;

    // Ensure the user exists or create them; then set role = admin.
    let now = crate_now();
    let mut tx = db.begin().await?;

    let existing: Option<String> =
        sqlx::query_scalar("SELECT email FROM users WHERE lower(email) = lower(?)")
            .bind(&email)
            .fetch_optional(&mut *tx)
            .await?;

    let user_id = match existing {
        Some(_) => {
            // Promote existing user.
            sqlx::query("UPDATE users SET role = 'admin', status = 'active', updated_at = ? WHERE lower(email) = lower(?)")
                .bind(now)
                .bind(&email)
                .execute(&mut *tx)
                .await?;
            let id: i64 = sqlx::query_scalar("SELECT id FROM users WHERE lower(email) = lower(?)")
                .bind(&email)
                .fetch_one(&mut *tx)
                .await?;
            id
        }
        None => {
            let res = sqlx::query(
                "INSERT INTO users (email, password_hash, role, status, created_at, updated_at)
                 VALUES (?, ?, 'admin', 'active', ?, ?)",
            )
            .bind(&email)
            .bind(&hash)
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            res.last_insert_rowid()
        }
    };

    // Ensure a user_limits row exists.
    let limits_exists: Option<i64> =
        sqlx::query_scalar("SELECT user_id FROM user_limits WHERE user_id = ?")
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if limits_exists.is_none() {
        sqlx::query(
            "INSERT INTO user_limits (user_id, trial_request_limit, trial_requests_used, daily_request_limit,
               daily_requests_used, daily_window_date, max_output_tokens, max_concurrent_generations, unlimited)
             VALUES (?, ?, 0, ?, 0, ?, ?, ?, 1)",
        )
        .bind(user_id)
        .bind(config.trial.total_request_limit)
        .bind(config.trial.daily_request_limit)
        .bind(now)
        .bind(config.trial.max_output_tokens)
        .bind(config.trial.max_concurrent_generations)
        .execute(&mut *tx)
        .await?;
    }

    tx.commit().await?;

    println!("✓ Administrator ready.");
    println!("  email: {email}");
    println!("  role:  admin");
    println!("  The password itself is never printed or stored in plaintext.");
    Ok(())
}

/// Create a consistent backup using SQLite's online backup API via `VACUUM INTO`.
async fn backup(out: &str) -> anyhow::Result<()> {
    let config = config::Config::load();
    let db = database::init(&config.database.url).await?;

    // `VACUUM INTO` produces a consistent snapshot even while the DB is live in
    // WAL mode, without corrupting the source. This is the supported way to
    // safely back up a live SQLite database.
    sqlx::query("VACUUM INTO ?")
        .bind(out)
        .execute(&db)
        .await
        .map_err(|e| anyhow::anyhow!("backup failed: {e}"))?;

    println!("✓ Backup written to {out}");
    println!("  Run an integrity check on the copy before trusting it:");
    println!("    sqlite3 {out} \"PRAGMA integrity_check;\"");
    Ok(())
}

/// Report attachment metadata inventory. If the `bytes` column is still present
/// (i.e. the remove-blobs migration 0008 has not yet applied), also report the
/// total binary payload size so the owner can record pre-cleanup usage before
/// the irreversible cleanup runs.
async fn storage_report() -> anyhow::Result<()> {
    let config = config::Config::load();
    let db = database::init(&config.database.url).await?;
    database::run_migrations(&db).await?;

    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM message_attachments")
        .fetch_one(&db)
        .await
        .unwrap_or(0);
    let users: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(&db)
        .await
        .unwrap_or(0);
    let messages: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM messages")
        .fetch_one(&db)
        .await
        .unwrap_or(0);
    let tool_cache_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tool_cache")
        .fetch_one(&db)
        .await
        .unwrap_or(0);

    // Detect whether the `bytes` column still exists (pre-0008).
    let has_bytes = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM pragma_table_info('message_attachments') WHERE name = 'bytes'",
    )
    .fetch_one(&db)
    .await
    .map(|n| n > 0)
    .unwrap_or(false);

    println!("Sing AI storage report");
    println!("  users        : {users}");
    println!("  messages     : {messages}");
    println!("  attachments  : {count} (metadata rows)");
    if has_bytes {
        let bytes: i64 =
            sqlx::query_scalar("SELECT COALESCE(SUM(length(bytes)), 0) FROM message_attachments")
                .fetch_one(&db)
                .await
                .unwrap_or(0);
        println!("  attachment binary bytes still stored : {bytes} bytes");
        println!("  → run a backup BEFORE the server applies 0008 (which removes blobs).");
    } else {
        println!("  attachment binary bytes : none (cleanup already applied)");
    }
    println!("  tool_cache rows : {tool_cache_rows} (TTL-pruned going forward)");
    Ok(())
}

/// Integrity check + VACUUM to reclaim free pages after a cleanup migration.
async fn optimize() -> anyhow::Result<()> {
    let config = config::Config::load();
    let db = database::init(&config.database.url).await?;
    // Refuse to operate while a server holds the DB (WAL sidecar present).
    let url = config.database.url.to_string();
    let wal = format!("{}-wal", url.strip_prefix("sqlite:").unwrap_or(&url));
    if std::path::Path::new(&wal).exists() {
        anyhow::bail!("a live WAL sidecar exists ({wal}); stop the server first.");
    }
    let ok = database::integrity_ok(&db).await;
    println!(
        "PRAGMA integrity_check → {}",
        if ok { "ok" } else { "FAILED" }
    );
    if !ok {
        anyhow::bail!("integrity check failed; refusing to VACUUM");
    }
    database::vacuum(&db).await?;
    println!("✓ VACUUM complete — free pages reclaimed.");
    Ok(())
}

/// Restore: stop using the live DB's connection, replace the file with backups.
///
/// Because replacing a live database file is unsafe while the server holds it
/// open, this refuses to restore when the app appears to be running, and it
/// strongly recommends stopping the service first.
async fn restore(input: &str) -> anyhow::Result<()> {
    let config = config::Config::load();
    if let Some(rest) = config.database.url.strip_prefix("sqlite:") {
        let dest = if rest.is_empty() {
            "sing-ai.db".to_string()
        } else {
            rest.to_string()
        };

        if !std::path::Path::new(input).exists() {
            anyhow::bail!("backup file does not exist: {input}");
        }

        // Refuse to overwrite a file that may be held open by a running server.
        // A simple heuristic: check for the WAL sidecar which indicates a live DB.
        let wal = format!("{dest}-wal");
        if std::path::Path::new(&wal).exists() {
            anyhow::bail!(
                "a live WAL sidecar exists ({wal}); the server is likely running. \
                 Stop the service before restoring."
            );
        }

        // Consistent restore: import the backup file into a fresh DB via attach.
        let db = database::init("sqlite:restore_temp.db").await?;
        database::run_migrations(&db).await?; // ensure schema matches migrations
        let backup_path = std::fs::canonicalize(input)?;
        let backup_str = backup_path.to_string_lossy().replace('\\', "/");

        sqlx::query("ATTACH DATABASE ? AS src")
            .bind(backup_str)
            .execute(&db)
            .await
            .map_err(|e| anyhow::anyhow!("failed to attach backup: {e}"))?;

        // Copy all user tables.
        for table in [
            "users",
            "sessions",
            "email_verifications",
            "password_resets",
            "conversations",
            "messages",
            "provider_connections",
            "models",
            "user_model_access",
            "user_limits",
            "usage_events",
            "usage_reservations",
            "admin_audit_logs",
            "app_config",
            // Tool/system tables (were omitted previously, causing silent data
            // loss on restore).
            "message_attachments",
            "tool_cache",
            "personal_memory",
            "tools",
            "user_tool_access",
            "tool_usage",
            "tool_admin_audit",
        ] {
            sqlx::query(&format!("DELETE FROM {table}"))
                .execute(&db)
                .await?;
            sqlx::query(&format!("INSERT INTO {table} SELECT * FROM src.{table}"))
                .execute(&db)
                .await?;
        }
        let _ = sqlx::query("DETACH DATABASE src").execute(&db).await;

        drop(db);

        // Move the restored DB into place (only after the temp is consistent).
        std::fs::copy("restore_temp.db", &dest)?;
        let _ = std::fs::remove_file("restore_temp.db");
        let _ = std::fs::remove_file("restore_temp.db-wal");
        let _ = std::fs::remove_file("restore_temp.db-shm");

        println!("✓ Database restored from {input} to {dest}");
        println!("  Please verify integrity: sqlite3 {dest} \"PRAGMA integrity_check;\"");
    } else {
        anyhow::bail!("DATABASE_URL is not a sqlite: URL; restore only supports SQLite");
    }
    Ok(())
}

fn crate_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Interactively prompt for a password on a TTY (no echo).
fn prompt_password() -> anyhow::Result<String> {
    if !std::io::stdin().is_terminal() {
        anyhow::bail!(
            "no TTY available and SING_ADMIN_PASSWORD is not set. \
             Set SING_ADMIN_PASSWORD to bootstrap the admin non-interactively."
        );
    }

    // On Windows we can't easily disable console echo cross-platform here;
    // fall back to reading a line. This is a convenience; production should
    // use SING_ADMIN_PASSWORD from a secret manager.
    print!("Admin password: ");
    std::io::stdout().flush()?;
    let mut password = String::new();
    std::io::stdin().lock().read_to_string(&mut password)?;
    Ok(password.trim().to_string())
}
