//! Usage limits, quota reservation, and accounting.
//!
//! Policy: a **request consumes a concurrency slot when it is actually served**.
//! We use short atomic transactions with a reservation row:
//!
//! 1. **Begin**: a `usage_reservations` row is created (status `active`) and the
//!    user's concurrency cap is checked. If the reservation cannot be created
//!    (over the concurrency cap), the whole request is rejected in O(1).
//! 2. **Settle**: when the provider call completes or is cancelled, the
//!    reservation is marked `completed` / `cancelled` / `failed`.
//!
//! Trial/daily request counts and the per-user output cap are **retired**: they
//! are no longer enforced or surfaced. Credit balances (see [`wallet`]) are the
//! only spend control.
//!
//! [`accounting`] is the provider-independent, model-weighted usage ledger.

pub mod accounting;
pub mod wallet;

use sqlx::SqlitePool;
use std::collections::HashMap;
use uuid::Uuid;

use super::auth::now_unix;
use crate::errors::ApiError;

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
    let now = now_unix();

    // Single atomic transaction: read limits, enforce, then write.
    let mut tx = db.begin().await.map_err(|_| ApiError::internal())?;

    let limits = load_limits_in_tx(&mut *tx, user_id).await?;

    if !limits.unlimited {
        // Concurrency: count active (non-expired) reservations.
        let active: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM usage_reservations WHERE user_id = ? AND status = 'active' AND expires_at > ?",
        )
        .bind(user_id)
        .bind(now)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| ApiError::internal())?;

        if limits.max_concurrent_generations > 0 && active >= limits.max_concurrent_generations {
            return Err(ApiError::too_many_requests(
                "too many concurrent generations; wait for the current one to finish",
            ));
        }
    }

    sqlx::query(
        "INSERT INTO usage_reservations (user_id, request_id, status, expires_at, created_at)
         VALUES (?, ?, 'active', ?, ?)",
    )
    .bind(user_id)
    .bind(&request_id)
    .bind(now + GRACE_SECONDS)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal())?;

    tx.commit().await.map_err(|_| ApiError::internal())?;

    Ok(Reservation { request_id })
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

/// Load a user's limits (defensive default row creation).
async fn load_limits_in_tx<'e, E>(exec: E, user_id: i64) -> Result<UserLimits, ApiError>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let row = sqlx::query_as::<_, (i64, i64, i64)>(
        "SELECT user_id, max_concurrent_generations, unlimited FROM user_limits WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_optional(exec)
    .await
    .map_err(|_| ApiError::internal())?
    .ok_or_else(ApiError::internal)?;

    Ok(UserLimits {
        user_id: row.0,
        max_concurrent_generations: row.1,
        unlimited: row.2 != 0,
    })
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
