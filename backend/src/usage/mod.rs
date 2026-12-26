//! Usage limits, quota reservation, and accounting.
//!
//! Policy: a **request consumes a concurrency slot when it is actually served**.
//! We use short atomic transactions with a reservation row:
//!
//! 1. **Begin**: a `usage_reservations` row is created (status `active`) and the
//!    user's concurrency cap is checked atomically. A bounded retry allows
//!    an immediately preceding disconnect to finish its cleanup.
//! 2. **Settle**: when the provider call completes or is cancelled, the
//!    reservation is marked `completed` / `cancelled` / `failed`.
//!
//! Trial/daily request counts and the per-user output cap are **retired**: they
//! are no longer enforced or surfaced. Credit balances (see [`wallet`]) are the
//! only spend control.
//!
//! [`accounting`] is the provider-independent, model-weighted usage ledger.

pub mod accounting;
pub mod images;
pub mod wallet;

use sqlx::SqlitePool;
use std::collections::HashMap;
use uuid::Uuid;

use super::auth::now_unix;
use crate::errors::ApiError;

/// One-time, transactional upgrade of the previous signup default. Respect
/// explicit operator configuration and never replace a recorded admin choice.
pub async fn upgrade_parallel_defaults(db: &SqlitePool, cap: i64) -> Result<u64, sqlx::Error> {
    if cap <= 1 {
        return Ok(0);
    }
    let mut tx = db.begin().await?;
    let first = sqlx::query("INSERT OR IGNORE INTO app_config (key, value) VALUES ('parallel_chat_defaults_v1', 'applied')")
        .execute(&mut *tx).await?.rows_affected();
    let count = if first == 1 {
        sqlx::query("UPDATE user_limits SET max_concurrent_generations = ?
            WHERE max_concurrent_generations = 1 AND unlimited = 0
              AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_limits.user_id
                  AND u.role = 'user' AND user_limits.updated_at <= u.created_at + 5)
              AND NOT EXISTS (SELECT 1 FROM admin_audit_logs a
                  WHERE a.target_user_id = user_limits.user_id AND a.action = 'user.limits_updated')")
            .bind(cap).execute(&mut *tx).await?.rows_affected()
    } else {
        0
    };
    tx.commit().await?;
    Ok(count)
}

/// How long a reservation may stay `active` (holding a concurrency slot) before
/// it is considered abandoned. Generations that stream longer than this are
/// reclaimed by the concurrency check, which expires old active slots.
const GRACE_SECONDS: i64 = 5 * 60;

/// Outcome of a settled request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    /// User (or app) cancelled generation.
    Cancelled,
    /// Upstream never accepted the request.
    Failed,
    /// Generation is genuinely PAUSED for a user answer (ask_user), not finished
    /// and not cancelled. Releases the concurrency slot and is tracked distinctly
    /// from completed/cancelled/failed for honest accounting.
    Paused,
}

/// Result of attempting to begin a generation.
#[derive(Debug)]
pub struct Reservation {
    pub request_id: String,
}

/// The `user_limits` row, used by the admin dashboard too.
///
/// `trial_request_limit`, `daily_request_limit` and `max_output_tokens` are
/// retained for schema compatibility but are always `-1` (unlimited) and are no
/// longer enforced or shown. Only the concurrency cap and `unlimited` matter.
#[derive(Debug, Clone, serde::Serialize)]
pub struct UserLimits {
    pub user_id: i64,
    pub max_concurrent_generations: i64,
    pub unlimited: bool,
}

/// Whether a user has unlimited quota (bypasses request counts AND credit
/// reservations). A missing limits row means not unlimited.
pub async fn is_unlimited(db: &SqlitePool, user_id: i64) -> bool {
    sqlx::query_scalar::<_, i64>("SELECT unlimited FROM user_limits WHERE user_id = ?")
        .bind(user_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .map(|v| v != 0)
        .unwrap_or(false)
}

/// Begin a generation: reserve a concurrency slot. Trial/daily request counts and
/// the per-user output cap are retired, so the only gate here is the concurrency
/// cap (and `unlimited`, which bypasses it).
pub async fn begin_generation(db: &SqlitePool, user_id: i64) -> Result<Reservation, ApiError> {
    let request_id = Uuid::new_v4().to_string();
    // Stop can return control before the previous HTTP stream has been dropped.
    // Only retry admission. No provider request or credit hold has started yet.
    // The INSERT takes the write lock before checking the count, and no lock or
    // connection is held while waiting for the cancelled turn to release its slot.
    for delay in [0, 50, 100, 200, 300] {
        if delay != 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        let now = now_unix();
        let inserted = sqlx::query(
            "INSERT INTO usage_reservations (user_id, request_id, status, expires_at, created_at)
             SELECT user_id, ?1, 'active', ?2, ?3 FROM user_limits u
             WHERE user_id = ?4 AND (unlimited OR max_concurrent_generations <= 0 OR
               (SELECT COUNT(*) FROM usage_reservations r
                WHERE r.user_id=u.user_id AND r.status='active' AND r.expires_at>?3)
                 < u.max_concurrent_generations)",
        )
        .bind(&request_id)
        .bind(now + GRACE_SECONDS)
        .bind(now)
        .bind(user_id)
        .execute(db)
        .await
        .map_err(|_| ApiError::internal())?;
        if inserted.rows_affected() == 1 {
            return Ok(Reservation { request_id });
        }
    }
    Err(ApiError::too_many_requests(
        "Your account has reached its simultaneous reply limit. Stop one reply or try again when it finishes.",
    ))
}

/// Settle a reservation. Idempotent: a reservation that is no longer `active`
/// (already settled) is left untouched.
pub async fn settle_generation(
    db: &SqlitePool,
    user_id: i64,
    request_id: &str,
    outcome: Outcome,
) -> Result<(), ApiError> {
    let now = now_unix();
    if outcome == Outcome::Cancelled {
        // Preserve completed pass charges. Only return outstanding holds for
        // this exact turn, before making its generation slot available again.
        if let Err(error) = wallet::release_cancelled_passes(db, user_id, request_id).await {
            tracing::warn!(%error, "could not release cancelled credit holds");
        }
    }
    let status_str = match outcome {
        Outcome::Completed => "completed",
        Outcome::Cancelled => "cancelled",
        Outcome::Failed => "failed",
        Outcome::Paused => "paused",
    };

    sqlx::query(
        "UPDATE usage_reservations SET status = ?, expires_at = ?
         WHERE user_id = ? AND request_id = ? AND status = 'active'",
    )
    .bind(status_str)
    .bind(now)
    .bind(user_id)
    .bind(request_id)
    .execute(db)
    .await
    .map_err(|_| ApiError::internal())?;

    Ok(())
}

/// Record a usage event for analytics.
#[allow(clippy::too_many_arguments)]
pub async fn record_usage(
    db: &SqlitePool,
    user_id: i64,
    model_id: Option<i64>,
    provider: Option<&str>,
    status: &str,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    _request_id: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO usage_events (user_id, model_id, provider, request_status, input_tokens, output_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(user_id)
    .bind(model_id)
    .bind(provider)
    .bind(status)
    .bind(input_tokens)
    .bind(output_tokens)
    .bind(now_unix())
    .execute(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(())
}

impl UserLimits {
    /// A summary for the client / dashboard that hides nothing sensitive.
    pub fn to_map(&self) -> HashMap<String, i64> {
        let mut m = HashMap::new();
        m.insert(
            "max_concurrent_generations".into(),
            self.max_concurrent_generations,
        );
        m.insert("unlimited".into(), self.unlimited as i64);
        m
    }
}

/// Apply an admin patch to a user's limits. Only the provided fields change.
/// If the user has no `user_limits` row yet, one is created with defaults.
pub async fn admin_update_limits(
    db: &SqlitePool,
    user_id: i64,
    patch: &crate::admin::service::LimitPatch,
) -> Result<(), ApiError> {
    let now = now_unix();

    // Ensure a row exists.
    let exists: Option<i64> =
        sqlx::query_scalar("SELECT user_id FROM user_limits WHERE user_id = ?")
            .bind(user_id)
            .fetch_optional(db)
            .await
            .map_err(|_| ApiError::internal())?;
    if exists.is_none() {
        sqlx::query("INSERT INTO user_limits (user_id, unlimited, updated_at) VALUES (?, 0, ?)")
            .bind(user_id)
            .bind(now)
            .execute(db)
            .await
            .map_err(|_| ApiError::internal())?;
    }

    let current = get_limits(db, user_id).await?;

    let new_max_conc = patch
        .max_concurrent_generations
        .unwrap_or(current.max_concurrent_generations);
    let new_unlimited = match patch.unlimited {
        Some(u) => u as i64,
        None => current.unlimited as i64,
    };

    sqlx::query(
        "UPDATE user_limits
         SET max_concurrent_generations = ?, unlimited = ?, updated_at = ?
         WHERE user_id = ?",
    )
    .bind(new_max_conc)
    .bind(new_unlimited)
    .bind(now)
    .bind(user_id)
    .execute(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(())
}

/// Read a user's limits for the `/api/limits` endpoint. Creates a row if absent.
pub async fn get_limits(db: &SqlitePool, user_id: i64) -> Result<UserLimits, ApiError> {
    let row = sqlx::query_as::<_, (i64, i64, i64)>(
        "SELECT user_id, max_concurrent_generations, unlimited FROM user_limits WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_optional(db)
    .await
    .map_err(|_| ApiError::internal())?;

    if let Some((uid, mc, un)) = row {
        return Ok(UserLimits {
            user_id: uid,
            max_concurrent_generations: mc,
            unlimited: un != 0,
        });
    }

    // Defensive default (should only happen for very old rows).
    sqlx::query("INSERT INTO user_limits (user_id, unlimited, updated_at) VALUES (?, 0, ?)")
        .bind(user_id)
        .bind(now_unix())
        .execute(db)
        .await
        .map_err(|_| ApiError::internal())?;

    Ok(UserLimits {
        user_id,
        max_concurrent_generations: -1,
        unlimited: false,
    })
}
