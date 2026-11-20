//! Database pool initialization, migrations location, and shared helpers.
//!
//! We use **runtime-checked** SQL queries (not the compile-time `query!`/`from_row`
//! macros) because the database is a dynamic file-backed SQLite database that is
//! created at runtime; compile-time checking would require a live database during
//! `cargo build`, which we want to avoid for local and CI ergonomics. Types are
//! still checked at the query layer via `try_` decoding.

use std::str::FromStr;
use std::time::Duration;

use sqlx::migrate::Migrator;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions};
use sqlx::ConnectOptions;

/// Pool of SQLite connections. Cheap to clone.
pub type DbPool = SqlitePool;

/// Migrations directory relative to the crate root.
pub const MIGRATIONS_DIR: &str = "../database/migrations";

pub async fn init(url: &str) -> anyhow::Result<DbPool> {
    // Ensure the parent directory exists.
    if let Some(rest) = url.strip_prefix("sqlite:") {
        if let Some(pos) = rest.rfind('/') {
            let dir = &rest[..pos];
            if !dir.is_empty() && dir != ":memory:" {
                std::fs::create_dir_all(dir)?;
            }
        }
    }

    let options = SqliteConnectOptions::from_str(url)
        .map_err(|e| anyhow::anyhow!("invalid DATABASE_URL ({url}): {e}"))?
        .journal_mode(SqliteJournalMode::Wal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(15))
        .create_if_missing(true)
        .log_statements(tracing::log::LevelFilter::Warn);

    let pool = SqlitePoolOptions::new()
        .max_connections(16)
        .min_connections(1)
        .acquire_timeout(Duration::from_secs(10))
        .max_lifetime(Duration::from_secs(30 * 60))
        .connect_with(options)
        .await?;

    Ok(pool)
}

/// Apply migrations. Idempotent; safe to call on every startup.
pub async fn run_migrations(pool: &DbPool) -> anyhow::Result<()> {
    let migrator = Migrator::new(std::path::Path::new(MIGRATIONS_DIR)).await?;
    migrator.run(pool).await?;
    Ok(())
}

/// Lightweight post-startup SQLite maintenance (safe, non-blocking-ish):
/// a WAL checkpoint plus `PRAGMA optimize`. This keeps page usage tidy and
/// refreshes the query planner without a heavy, lock-holding VACUUM on every
/// boot. A full `VACUUM` (to reclaim freed pages after a cleanup migration) is a
/// deliberate, operator-invoked operation, not done automatically here.
pub async fn run_maintenance(pool: &DbPool) -> anyhow::Result<()> {
    let _ = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(pool)
        .await;
    let _ = sqlx::query("PRAGMA optimize").execute(pool).await;
    Ok(())
}

/// Run `PRAGMA integrity_check` and return `true` if the database is intact.
pub async fn integrity_ok(pool: &DbPool) -> bool {
    sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
        .fetch_one(pool)
        .await
        .map(|r| r.eq_ignore_ascii_case("ok"))
        .unwrap_or(false)
}

/// Reclaim free pages with a `VACUUM`. This is deliberately a separate,
/// operator-invoked operation (locks the DB and can be slow on large files);
/// call it after a cleanup migration has freed significant space.
pub async fn vacuum(pool: &DbPool) -> anyhow::Result<()> {
    sqlx::query("VACUUM").execute(pool).await?;
    Ok(())
}

/// List applied migrations (for diagnostics).
pub async fn list_applied_migrations(pool: &DbPool) -> anyhow::Result<Vec<String>> {
    let rows =
        sqlx::query_scalar::<_, String>("SELECT version FROM _sqlx_migrations ORDER BY version")
            .fetch_all(pool)
            .await?;
    Ok(rows)
}
