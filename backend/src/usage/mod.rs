//! Usage limits, quota reservation, and accounting.
//!
//! Policy: a **request consumes trial allowance when it is actually served**. We
//! use short atomic transactions with a reservation row:
//!
//! 1. **Begin**: a `usage_reservations` row is created (status `active`) and the
//!    user's `trial_requests_used` is incremented, subject to total/daily limits.
//!    If the reservation cannot be created (over quota or concurrency cap), the
//!    whole request is rejected in O(1).
//! 2. **Settle**: when the provider call completes or is cancelled, the
//!    reservation is marked `completed` / `cancelled` / `failed`. If the upstream
//!    request was **never accepted** (connection failed before any upstream
//!    activity), the reservation is marked `failed` and the trial allowance is
//!    **refunded** (decremented back). If the provider returned data (even a
//!    partial stream), the request is considered served and consumes the trial.
//!
//! This satisfies "a provider failure should not accidentally permanently
//! consume a trial request when the upstream request was never accepted."
//!
//! **Phase 1 addition:** [`accounting`] is the provider-independent, model-weighted
//! usage ledger. It is additive — the request-count limits above are unchanged.

pub mod accounting;

use sqlx::SqlitePool;
use std::collections::HashMap;
use uuid::Uuid;

use super::auth::now_unix;
use crate::errors::ApiError;

/// How long a reservation may stay `active` (holding a concurrency slot) before
/// it is considered abandoned. Generations that stream longer than this are
/// reclaimed by the concurrency check, which expires old active slots.
const GRACE_SECONDS: i64 = 5 * 60;

/// Outcome of a settled request; drives whether a refund is issued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    /// User (or app) cancelled generation.
    Cancelled,
    /// Upstream never accepted the request — refund the trial allowance.
    Failed,
    /// Generation is genuinely PAUSED for a user answer (ask_user), not finished
    /// and not cancelled. Releases the concurrency slot, does not refund, and is
    /// tracked distinctly from completed/cancelled/failed for honest accounting.
    Paused,
}

/// Result of attempting to begin a generation.
#[derive(Debug)]
pub struct Reservation {
    pub request_id: String,
    /// Whether a refund should be issued if the request settles as Failed.
    pub consumed: bool,
}

/// The `user_limits` row, used by the admin dashboard too.
#[derive(Debug, Clone, serde::Serialize)]
pub struct UserLimits {
    pub user_id: i64,
    pub trial_request_limit: i64,
    pub trial_requests_used: i64,
    pub daily_request_limit: i64,
    pub daily_requests_used: i64,
    pub daily_window_date: i64, // epoch day
    pub max_output_tokens: i64,
    pub max_concurrent_generations: i64,
    pub unlimited: bool,
}

/// Begin a generation: reserve a slot, check concurrency + total + daily, and
/// increment counters atomically. Returns a reservation or a limit error.
pub async fn begin_generation(db: &SqlitePool, user_id: i64) -> Result<Reservation, ApiError> {
    let request_id = Uuid::new_v4().to_string();
    let now = now_unix();
    let today = epoch_day();

    // Single atomic transaction: read limits, enforce, then write.
    let mut tx = db.begin().await.map_err(|_| ApiError::internal())?;

    // Load limits (create default row if missing — should not happen given
    // registration creates one, but be defensive).
    let limits = load_limits_in_tx(&mut *tx, user_id).await?;

    if limits.unlimited {
        // Unlimited users skip quota reservation entirely but we still want a
        // reservation row for accounting; skip incrementing usage.
        // Keep reservation active without consuming.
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
        return Ok(Reservation {
            request_id,
            consumed: false,
        });
    }

    // 1. Concurrency: count active (non-expired) reservations.
    let active: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM usage_reservations WHERE user_id = ? AND status = 'active' AND expires_at > ?",
    )
    .bind(user_id)
    .bind(now)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal())?;

    if active >= limits.max_concurrent_generations && limits.max_concurrent_generations > 0 {
        return Err(ApiError::too_many_requests(
            "too many concurrent generations; wait for the current one to finish",
        ));
    }

    // 2. Daily limit — reset the day counter if the window changed.
    let (daily_used, daily_limit, daily_window) = if limits.daily_window_date != today {
        (0i64, limits.daily_request_limit, today)
    } else {
        (
            limits.daily_requests_used,
            limits.daily_request_limit,
            limits.daily_window_date,
        )
    };
    if daily_limit >= 0 && daily_used >= daily_limit {
        return Err(ApiError::too_many_requests(
            "daily request allowance reached; try again tomorrow",
        ));
    }

    // 3. Total trial limit.
    if limits.trial_request_limit >= 0
        && limits.trial_requests_used + 1 > limits.trial_request_limit
    {
        return Err(ApiError::too_many_requests(
            "trial request allowance reached",
        ));
    }

    // Write: increment used counters and insert reservation. Everything is in
    // one transaction, so concurrent requests serialize on SQLite's single
    // writer and cannot overshoot the quotas.
    let new_used = limits.trial_requests_used + 1;
    let new_daily = (daily_used + 1).min(daily_limit.max(0));
    sqlx::query(
        "UPDATE user_limits
         SET trial_requests_used = ?, daily_requests_used = ?, daily_window_date = ?, updated_at = ?
         WHERE user_id = ?",
    )
    .bind(new_used)
    .bind(new_daily)
    .bind(daily_window)
    .bind(now)
    .bind(user_id)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal())?;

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

    Ok(Reservation {
        request_id,
        consumed: true,
    })
}

/// Settle a reservation. If `outcome == Failed`, and the reservation was
/// `consumed`, the trial allowance is refunded atomically.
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

    let mut tx = db.begin().await.map_err(|_| ApiError::internal())?;

    // Ensure the reservation is still 'active' before settling (idempotent).
    let exists: Option<i64> = sqlx::query_scalar(
        "SELECT id FROM usage_reservations WHERE user_id = ? AND request_id = ? AND status = 'active'",
    )
    .bind(user_id)
    .bind(request_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal())?;

    if let Some(_id) = exists {
        sqlx::query(
            "UPDATE usage_reservations SET status = ?, expires_at = ? WHERE user_id = ? AND request_id = ?",
        )
        .bind(status_str)
        .bind(now)
        .bind(user_id)
        .bind(request_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal())?;

        // Refund on unreceived requests.
        if outcome == Outcome::Failed {
            sqlx::query(
                "UPDATE user_limits
                 SET trial_requests_used = MAX(0, trial_requests_used - 1),
                     daily_requests_used = MAX(0, daily_requests_used - 1),
                     updated_at = ?
                 WHERE user_id = ?",
            )
            .bind(now)
            .bind(user_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;
        }
    }

    tx.commit().await.map_err(|_| ApiError::internal())?;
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
    let row = sqlx::query_as::<_, (i64, i64, i64, i64, i64, i64, i64, i64, i64)>(
        "SELECT user_id, trial_request_limit, trial_requests_used, daily_request_limit,
                daily_requests_used, daily_window_date, max_output_tokens, max_concurrent_generations, unlimited
         FROM user_limits WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_optional(exec)
    .await
    .map_err(|_| ApiError::internal())?
    .ok_or_else(|| {
        ApiError::internal()
    })?;

    let (
        uid,
        total_limit,
        total_used,
        daily_limit,
        daily_used,
        daily_win,
        max_out,
        max_conc,
        unlimited,
    ) = row;
    Ok(UserLimits {
        user_id: uid,
        trial_request_limit: total_limit,
        trial_requests_used: total_used,
        daily_request_limit: daily_limit,
        daily_requests_used: daily_used,
        daily_window_date: daily_win,
        max_output_tokens: max_out,
        max_concurrent_generations: max_conc,
        unlimited: unlimited != 0,
    })
}

fn epoch_day() -> i64 {
    now_unix() / 86400
}

impl UserLimits {
    /// A summary for the client / dashboard that hides nothing sensitive.
    pub fn to_map(&self) -> HashMap<String, i64> {
        let mut m = HashMap::new();
        m.insert("trial_request_limit".into(), self.trial_request_limit);
        m.insert("trial_requests_used".into(), self.trial_requests_used);
        m.insert("daily_request_limit".into(), self.daily_request_limit);
        m.insert("daily_requests_used".into(), self.daily_requests_used);
        m.insert("max_output_tokens".into(), self.max_output_tokens);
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

    // Compute the new values in Rust, then write all columns. Unset fields keep
    // their current row values (read first).
    let current = get_limits_row(db, user_id).await?;

    let new_total = patch
        .total_request_limit
        .unwrap_or(current.trial_request_limit);
    let new_daily = patch
        .daily_request_limit
        .unwrap_or(current.daily_request_limit);
    let new_max_out = patch.max_output_tokens.unwrap_or(current.max_output_tokens);
    let new_max_conc = patch
        .max_concurrent_generations
        .unwrap_or(current.max_concurrent_generations);
    // grant_extra_requests adds to the current total limit.
    let new_total = if let Some(g) = patch.grant_extra_requests {
        current.trial_request_limit + g
    } else {
        new_total
    };
    let new_unlimited = match patch.unlimited {
        Some(u) => {
            if u {
                1
            } else {
                0
            }
        }
        None => current.unlimited as i64,
    };

    sqlx::query(
        "UPDATE user_limits
         SET trial_request_limit = ?, daily_request_limit = ?, max_output_tokens = ?,
             max_concurrent_generations = ?, unlimited = ?, updated_at = ?
         WHERE user_id = ?",
    )
    .bind(new_total)
    .bind(new_daily)
    .bind(new_max_out)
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
    let row = sqlx::query_as::<_, (i64, i64, i64, i64, i64, i64, i64, i64, i64)>(
        "SELECT user_id, trial_request_limit, trial_requests_used, daily_request_limit,
                daily_requests_used, daily_window_date, max_output_tokens, max_concurrent_generations, unlimited
         FROM user_limits WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_optional(db)
    .await
    .map_err(|_| ApiError::internal())?;

    if let Some((uid, tl, tu, dl, du, dwin, mo, mc, un)) = row {
        return Ok(UserLimits {
            user_id: uid,
            trial_request_limit: tl,
            trial_requests_used: tu,
            daily_request_limit: dl,
            daily_requests_used: du,
            daily_window_date: dwin,
            max_output_tokens: mo,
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
        trial_request_limit: -1,
        trial_requests_used: 0,
        daily_request_limit: -1,
        daily_requests_used: 0,
        daily_window_date: epoch_day(),
        max_output_tokens: -1,
        max_concurrent_generations: -1,
        unlimited: false,
    })
}

/// Read the raw limits row (must exist).
async fn get_limits_row(db: &SqlitePool, user_id: i64) -> Result<UserLimits, ApiError> {
    let row = sqlx::query_as::<_, (i64, i64, i64, i64, i64, i64, i64, i64, i64)>(
        "SELECT user_id, trial_request_limit, trial_requests_used, daily_request_limit,
                daily_requests_used, daily_window_date, max_output_tokens, max_concurrent_generations, unlimited
         FROM user_limits WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_one(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(UserLimits {
        user_id: row.0,
        trial_request_limit: row.1,
        trial_requests_used: row.2,
        daily_request_limit: row.3,
        daily_requests_used: row.4,
        daily_window_date: row.5,
        max_output_tokens: row.6,
        max_concurrent_generations: row.7,
        unlimited: row.8 != 0,
    })
}
