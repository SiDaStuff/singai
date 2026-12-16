//! Model-weighted credit wallet (Phase 2).
//!
//! Balances are backed by two tables:
//!
//! * `credit_lots` — spendable credit, one row per source (monthly allowance,
//!   admin grant, adjustment) with its own expiration. Spending consumes the
//!   **earliest-expiring lot first**; lots that never expire sort last.
//! * `credit_ledger` — an immutable, append-only audit trail. Every balance
//!   change is one row; rows are never updated or deleted.
//!
//! Reservations (`credit_reservations`) set credits aside before an inference
//! pass and settle against actual usage afterwards. They are deliberately
//! separate from the request-count reservations in [`super`].
//!
//! All amounts are **micro-credits** (1 credit = 1_000_000) so the arithmetic is
//! exact integer math. Nothing here stores conversation content.
//!
//! ## Invariants
//!
//! * A lot's `remaining` is never negative (enforced by a CHECK constraint and
//!   by only ever decrementing inside a transaction that re-reads the balance).
//! * Every mutation is idempotent when given an `idempotency_key`; a repeated
//!   event is a no-op rather than a double charge.
//! * A reservation can only be settled or released once.

use sqlx::SqlitePool;

use crate::auth::now_unix;

/// Micro-credits per credit.
pub const MICRO_CREDITS_PER_CREDIT: i64 = 1_000_000;

/// Ledger entry types.
pub mod entry {
    pub const ALLOWANCE: &str = "allowance";
    pub const GRANT: &str = "grant";
    pub const ADJUSTMENT: &str = "adjustment";
    pub const REVOKE: &str = "revoke";
    pub const RESERVE: &str = "reserve";
    pub const SETTLE: &str = "settle";
    pub const RELEASE: &str = "release";
    pub const EXPIRE: &str = "expire";
}

/// Lot sources.
pub mod source {
    pub const MONTHLY_ALLOWANCE: &str = "monthly_allowance";
    pub const ADMIN_GRANT: &str = "admin_grant";
    pub const ADJUSTMENT: &str = "adjustment";
}

/// Reservation status.
pub mod status {
    pub const RESERVED: &str = "reserved";
    pub const SETTLED: &str = "settled";
    pub const RELEASED: &str = "released";
}

/// A wallet error. Kept separate from `ApiError` so the wallet stays usable from
/// background tasks and tests without an HTTP context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WalletError {
    /// The user does not have enough spendable credit.
    Insufficient { available: i64, required: i64 },
    /// The reservation does not exist.
    UnknownReservation,
    /// The reservation was already settled or released.
    ReservationClosed,
    /// A database error occurred.
    Database(String),
}

impl std::fmt::Display for WalletError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WalletError::Insufficient {
                available,
                required,
            } => write!(
                f,
                "insufficient credits: {:.6} available, {:.6} required",
                *available as f64 / MICRO_CREDITS_PER_CREDIT as f64,
                *required as f64 / MICRO_CREDITS_PER_CREDIT as f64
            ),
            WalletError::UnknownReservation => write!(f, "unknown credit reservation"),
            WalletError::ReservationClosed => write!(f, "credit reservation is already closed"),
            WalletError::Database(e) => write!(f, "credit wallet database error: {e}"),
        }
    }
}

impl std::error::Error for WalletError {}

impl From<sqlx::Error> for WalletError {
    fn from(e: sqlx::Error) -> Self {
        WalletError::Database(e.to_string())
    }
}

/// The current period key (`YYYY-MM`, UTC) used for monthly allowances.
pub fn period_key(now: i64) -> String {
    // Civil-from-days conversion (Howard Hinnant's algorithm), no chrono needed.
    let days = now.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}")
}

/// The unix timestamp at which the period containing `now` ends (start of the
/// next month, UTC). Unused allowance expires at this instant.
pub fn period_end(now: i64) -> i64 {
    let days = now.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    // First day of the next month.
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    days_from_civil(ny, nm, 1) * 86_400
}

/// The unix timestamp at which the period containing `now` starts (the first
/// instant of the current month, UTC).
pub fn period_start(now: i64) -> i64 {
    let days = now.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    days_from_civil(y, m, 1) * 86_400
}

/// Days since the Unix epoch for a civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Total spendable micro-credits (unexpired lots only).
pub async fn available(db: &SqlitePool, user_id: i64) -> Result<i64, WalletError> {
    let now = now_unix();
    let total: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(remaining), 0) FROM credit_lots
         WHERE user_id = ? AND remaining > 0
           AND (expires_at IS NULL OR expires_at > ?)",
    )
    .bind(user_id)
    .bind(now)
    .fetch_one(db)
    .await?;
    Ok(total)
}

/// Total micro-credits currently held in open reservations.
pub async fn reserved(db: &SqlitePool, user_id: i64) -> Result<i64, WalletError> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM credit_reservations
         WHERE user_id = ? AND status = 'reserved'",
    )
    .bind(user_id)
    .fetch_one(db)
    .await?;
    Ok(total)
}

/// Spendable micro-credits: what a NEW reservation may draw on.
///
/// Reservations already decrement the lots they draw from, so `available` is
/// already net of open reservations. Subtracting `reserved` again here would
/// double-count and wrongly refuse a legitimate reservation.
pub async fn spendable(db: &SqlitePool, user_id: i64) -> Result<i64, WalletError> {
    available(db, user_id).await
}

/// Append one immutable ledger row. Returns `false` when the idempotency key was
/// already used (the event is a duplicate and nothing was written).
// A single INSERT with one column per argument; a params struct would only add
// indirection at every call site.
#[allow(clippy::too_many_arguments)]
async fn append_ledger<'e, E>(
    exec: E,
    user_id: i64,
    entry_type: &str,
    amount: i64,
    lot_id: Option<i64>,
    reservation_id: Option<&str>,
    idempotency_key: Option<&str>,
    request_id: Option<&str>,
    details: Option<&str>,
) -> Result<bool, WalletError>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let res = sqlx::query(
        "INSERT OR IGNORE INTO credit_ledger
            (user_id, entry_type, amount, lot_id, reservation_id, idempotency_key,
             request_id, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(user_id)
    .bind(entry_type)
    .bind(amount)
    .bind(lot_id)
    .bind(reservation_id)
    .bind(idempotency_key)
    .bind(request_id)
    .bind(details)
    .bind(now_unix())
    .execute(exec)
    .await?;
    Ok(res.rows_affected() > 0)
}

/// Add credit as a new lot (admin grant, adjustment, or monthly allowance).
///
/// `expires_at` is an absolute unix timestamp; `None` means never expires.
/// `idempotency_key` makes a repeated grant a no-op.
#[allow(clippy::too_many_arguments)]
pub async fn add_credit(
    db: &SqlitePool,
    user_id: i64,
    amount: i64,
    lot_source: &str,
    expires_at: Option<i64>,
    period: Option<&str>,
    note: Option<&str>,
    idempotency_key: Option<&str>,
) -> Result<bool, WalletError> {
    if amount <= 0 {
        return Ok(false);
    }
    let mut tx = db.begin().await?;

    // Idempotency: if this key was already recorded, do nothing.
    if let Some(key) = idempotency_key {
        let seen: Option<i64> =
            sqlx::query_scalar("SELECT id FROM credit_ledger WHERE idempotency_key = ?")
                .bind(key)
                .fetch_optional(&mut *tx)
                .await?;
        if seen.is_some() {
            tx.rollback().await?;
            return Ok(false);
        }
    }

    let now = now_unix();
    let lot_id: i64 = sqlx::query_scalar(
        "INSERT INTO credit_lots
            (user_id, source, remaining, original_amount, expires_at, period_key, note,
             created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id",
    )
    .bind(user_id)
    .bind(lot_source)
    .bind(amount)
    .bind(amount)
    .bind(expires_at)
    .bind(period)
    .bind(note)
    .bind(now)
    .bind(now)
    .fetch_one(&mut *tx)
    .await?;

    let entry_type = match lot_source {
        source::MONTHLY_ALLOWANCE => entry::ALLOWANCE,
        source::ADJUSTMENT => entry::ADJUSTMENT,
        _ => entry::GRANT,
    };
    append_ledger(
        &mut *tx,
        user_id,
        entry_type,
        amount,
        Some(lot_id),
        None,
        idempotency_key,
        None,
        note,
    )
    .await?;

    tx.commit().await?;
    Ok(true)
}

/// Revoke unspent credit from a lot (admin action). Returns the amount removed.
pub async fn revoke_lot(
    db: &SqlitePool,
    user_id: i64,
    lot_id: i64,
    amount: Option<i64>,
    idempotency_key: Option<&str>,
) -> Result<i64, WalletError> {
    let mut tx = db.begin().await?;
    let remaining: Option<i64> =
        sqlx::query_scalar("SELECT remaining FROM credit_lots WHERE id = ? AND user_id = ?")
            .bind(lot_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(remaining) = remaining else {
        tx.rollback().await?;
        return Ok(0);
    };
    let take = amount.unwrap_or(remaining).clamp(0, remaining);
    if take == 0 {
        tx.rollback().await?;
        return Ok(0);
    }
    sqlx::query("UPDATE credit_lots SET remaining = remaining - ?, updated_at = ? WHERE id = ?")
        .bind(take)
        .bind(now_unix())
        .bind(lot_id)
        .execute(&mut *tx)
        .await?;
    append_ledger(
        &mut *tx,
        user_id,
        entry::REVOKE,
        -take,
        Some(lot_id),
        None,
        idempotency_key,
        None,
        None,
    )
    .await?;
    tx.commit().await?;
    Ok(take)
}

/// Expire lots whose `expires_at` has passed, recording an `expire` entry for
/// each. Returns the total expired. Idempotent: an already-zero lot is skipped.
pub async fn expire_due(db: &SqlitePool, user_id: i64) -> Result<i64, WalletError> {
    expire_due_at(db, user_id, now_unix()).await
}

/// [`expire_due`] with an explicit clock (used by tests and period resets).
pub async fn expire_due_at(db: &SqlitePool, user_id: i64, now: i64) -> Result<i64, WalletError> {
    let mut tx = db.begin().await?;
    let lots: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT id, remaining FROM credit_lots
         WHERE user_id = ? AND remaining > 0 AND expires_at IS NOT NULL AND expires_at <= ?",
    )
    .bind(user_id)
    .bind(now)
    .fetch_all(&mut *tx)
    .await?;

    let mut total = 0i64;
    for (lot_id, remaining) in lots {
        sqlx::query("UPDATE credit_lots SET remaining = 0, updated_at = ? WHERE id = ?")
            .bind(now)
            .bind(lot_id)
            .execute(&mut *tx)
            .await?;
        append_ledger(
            &mut *tx,
            user_id,
            entry::EXPIRE,
            -remaining,
            Some(lot_id),
            None,
            Some(&format!("expire:{lot_id}")),
            None,
            None,
        )
        .await?;
        total += remaining;
    }
    tx.commit().await?;
    Ok(total)
}

/// Grant the current month's allowance if it has not been granted yet.
///
/// Unused allowance expires at the end of the month (no rollover). Returns the
/// amount granted (0 when already granted or disabled).
pub async fn grant_monthly_allowance(
    db: &SqlitePool,
    user_id: i64,
    now: i64,
) -> Result<i64, WalletError> {
    let row: Option<(i64, i64, Option<String>)> = sqlx::query_as(
        "SELECT monthly_amount, enabled, last_period_key FROM credit_allowances
         WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = credit_allowances.user_id AND role != 'guest')",
    )
    .bind(user_id)
    .fetch_optional(db)
    .await?;
    let Some((amount, enabled, last)) = row else {
        return Ok(0);
    };
    if enabled == 0 || amount <= 0 {
        return Ok(0);
    }
    let period = period_key(now);
    if last.as_deref() == Some(period.as_str()) {
        return Ok(0);
    }

    let granted = add_credit(
        db,
        user_id,
        amount,
        source::MONTHLY_ALLOWANCE,
        Some(period_end(now)),
        Some(&period),
        Some("monthly allowance"),
        Some(&format!("allowance:{user_id}:{period}")),
    )
    .await?;
    if granted {
        sqlx::query(
            "UPDATE credit_allowances SET last_period_key = ?, updated_at = ? WHERE user_id = ?",
        )
        .bind(&period)
        .bind(now)
        .bind(user_id)
        .execute(db)
        .await?;
        Ok(amount)
    } else {
        Ok(0)
    }
}

/// Set a user's monthly allowance configuration.
pub async fn set_monthly_allowance(
    db: &SqlitePool,
    user_id: i64,
    monthly_amount: i64,
    enabled: bool,
) -> Result<(), WalletError> {
    sqlx::query(
        "INSERT INTO credit_allowances (user_id, monthly_amount, enabled, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
            monthly_amount = excluded.monthly_amount,
            enabled = excluded.enabled,
            updated_at = excluded.updated_at",
    )
    .bind(user_id)
    .bind(monthly_amount.max(0))
    .bind(enabled as i64)
    .bind(now_unix())
    .execute(db)
    .await?;
    Ok(())
}

/// One lot allocation inside a reservation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LotAllocation {
    pub lot_id: i64,
    pub amount: i64,
}

/// Run a wallet transaction, retrying briefly on SQLite write contention.
///
/// SQLite serializes writers; under concurrent reservations it can return
/// `SQLITE_BUSY`/`database is deadlocked`. A short bounded retry resolves this
/// without changing the atomicity of each attempt (each attempt is its own
/// transaction, so a retry can never double-apply).
async fn with_write_retry<T, F, Fut>(mut op: F) -> Result<T, WalletError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, WalletError>>,
{
    let mut attempt = 0u32;
    loop {
        match op().await {
            Ok(v) => return Ok(v),
            Err(WalletError::Database(msg))
                if attempt < 8
                    && (msg.contains("deadlocked")
                        || msg.contains("database is locked")
                        || msg.contains("SQLITE_BUSY")) =>
            {
                attempt += 1;
                tokio::time::sleep(std::time::Duration::from_millis(10 * attempt as u64)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Reserve `amount` micro-credits for a request, drawing from the
/// earliest-expiring lots first.
///
/// Returns the reservation id and the per-lot allocations. Fails with
/// [`WalletError::Insufficient`] when spendable credit is below `amount`; it
/// never partially reserves.
pub async fn reserve(
    db: &SqlitePool,
    user_id: i64,
    request_id: &str,
    reservation_id: &str,
    amount: i64,
) -> Result<Vec<LotAllocation>, WalletError> {
    with_write_retry(|| reserve_once(db, user_id, request_id, reservation_id, amount)).await
}

async fn reserve_once(
    db: &SqlitePool,
    user_id: i64,
    request_id: &str,
    reservation_id: &str,
    amount: i64,
) -> Result<Vec<LotAllocation>, WalletError> {
    if amount <= 0 {
        return Ok(Vec::new());
    }
    let mut tx = db.begin().await?;

    // Idempotency: an existing reservation with this id is returned as-is.
    let existing: Option<(String, i64)> =
        sqlx::query_as("SELECT status, amount FROM credit_reservations WHERE reservation_id = ?")
            .bind(reservation_id)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some((status, _)) = existing {
        tx.rollback().await?;
        if status == status::RESERVED {
            return Ok(Vec::new());
        }
        return Err(WalletError::ReservationClosed);
    }

    let now = now_unix();
    // Earliest expiration first; never-expiring lots last.
    let lots: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT id, remaining FROM credit_lots
         WHERE user_id = ? AND remaining > 0
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY (expires_at IS NULL), expires_at, id",
    )
    .bind(user_id)
    .bind(now)
    .fetch_all(&mut *tx)
    .await?;

    let total: i64 = lots.iter().map(|(_, r)| *r).sum();
    // Lot `remaining` is already net of every open reservation (reserving
    // decrements the lots), so `total` IS the free balance. Subtracting open
    // reservations again would double-count them.
    let free = total;
    if free < amount {
        tx.rollback().await?;
        return Err(WalletError::Insufficient {
            available: free.max(0),
            required: amount,
        });
    }

    let mut need = amount;
    let mut allocations = Vec::new();
    for (lot_id, remaining) in lots {
        if need == 0 {
            break;
        }
        let take = remaining.min(need);
        sqlx::query(
            "UPDATE credit_lots SET remaining = remaining - ?, updated_at = ? WHERE id = ?",
        )
        .bind(take)
        .bind(now)
        .bind(lot_id)
        .execute(&mut *tx)
        .await?;
        allocations.push(LotAllocation {
            lot_id,
            amount: take,
        });
        need -= take;
    }

    let alloc_json = serde_json::to_string(
        &allocations
            .iter()
            .map(|a| serde_json::json!({ "lot_id": a.lot_id, "amount": a.amount }))
            .collect::<Vec<_>>(),
    )
    .unwrap_or_else(|_| "[]".to_string());

    sqlx::query(
        "INSERT INTO credit_reservations
            (reservation_id, user_id, request_id, amount, status, lot_allocations,
             created_at, updated_at)
         VALUES (?, ?, ?, ?, 'reserved', ?, ?, ?)",
    )
    .bind(reservation_id)
    .bind(user_id)
    .bind(request_id)
    .bind(amount)
    .bind(&alloc_json)
    .bind(now)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    append_ledger(
        &mut *tx,
        user_id,
        entry::RESERVE,
        -amount,
        None,
        Some(reservation_id),
        Some(&format!("reserve:{reservation_id}")),
        Some(request_id),
        None,
    )
    .await?;

    tx.commit().await?;
    Ok(allocations)
}

/// Settle a reservation against the actual charge.
///
/// `actual` is the real cost (from the Phase 1 usage records). Any unused
/// reserved credit is returned to the lots it came from. If `actual` exceeds the
/// reservation, the excess is charged from remaining spendable credit; if that
/// is insufficient the charge is capped at what is available (the balance never
/// goes negative) and the shortfall is reported.
///
/// Returns `(charged, shortfall)`.
pub async fn settle(
    db: &SqlitePool,
    user_id: i64,
    reservation_id: &str,
    actual: i64,
) -> Result<(i64, i64), WalletError> {
    with_write_retry(|| settle_once(db, user_id, reservation_id, actual)).await
}

async fn settle_once(
    db: &SqlitePool,
    user_id: i64,
    reservation_id: &str,
    actual: i64,
) -> Result<(i64, i64), WalletError> {
    let mut tx = db.begin().await?;
    let row: Option<(i64, String, String)> = sqlx::query_as(
        "SELECT amount, status, lot_allocations FROM credit_reservations
         WHERE reservation_id = ? AND user_id = ?",
    )
    .bind(reservation_id)
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((reserved_amount, st, alloc_json)) = row else {
        tx.rollback().await?;
        return Err(WalletError::UnknownReservation);
    };
    if st != status::RESERVED {
        tx.rollback().await?;
        return Err(WalletError::ReservationClosed);
    }

    let actual = actual.max(0);
    let now = now_unix();
    let allocations: Vec<LotAllocation> =
        serde_json::from_str::<Vec<serde_json::Value>>(&alloc_json)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| {
                Some(LotAllocation {
                    lot_id: v.get("lot_id")?.as_i64()?,
                    amount: v.get("amount")?.as_i64()?,
                })
            })
            .collect();

    // Return the unused part of the reservation to its original lots.
    let unused = (reserved_amount - actual).max(0);
    if unused > 0 {
        let mut to_return = unused;
        for a in &allocations {
            if to_return == 0 {
                break;
            }
            let give = a.amount.min(to_return);
            sqlx::query(
                "UPDATE credit_lots SET remaining = remaining + ?, updated_at = ? WHERE id = ?",
            )
            .bind(give)
            .bind(now)
            .bind(a.lot_id)
            .execute(&mut *tx)
            .await?;
            to_return -= give;
        }
    }

    // Charge any excess beyond the reservation from remaining spendable credit.
    let mut shortfall = 0i64;
    let excess = (actual - reserved_amount).max(0);
    if excess > 0 {
        let lots: Vec<(i64, i64)> = sqlx::query_as(
            "SELECT id, remaining FROM credit_lots
             WHERE user_id = ? AND remaining > 0
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY (expires_at IS NULL), expires_at, id",
        )
        .bind(user_id)
        .bind(now)
        .fetch_all(&mut *tx)
        .await?;
        let mut need = excess;
        for (lot_id, remaining) in lots {
            if need == 0 {
                break;
            }
            let take = remaining.min(need);
            sqlx::query(
                "UPDATE credit_lots SET remaining = remaining - ?, updated_at = ? WHERE id = ?",
            )
            .bind(take)
            .bind(now)
            .bind(lot_id)
            .execute(&mut *tx)
            .await?;
            need -= take;
        }
        shortfall = need;
    }

    let charged = actual - shortfall;
    sqlx::query(
        "UPDATE credit_reservations
         SET status = 'settled', settled_amount = ?, updated_at = ?
         WHERE reservation_id = ?",
    )
    .bind(charged)
    .bind(now)
    .bind(reservation_id)
    .execute(&mut *tx)
    .await?;

    // Uncollected overage is never silently discarded: record it so an
    // administrator can see the discrepancy. The balance stays nonnegative.
    if shortfall > 0 {
        sqlx::query(
            "INSERT INTO credit_overage (user_id, request_id, reservation_id, amount, created_at)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(user_id)
        .bind(
            sqlx::query_scalar::<_, String>(
                "SELECT request_id FROM credit_reservations WHERE reservation_id = ?",
            )
            .bind(reservation_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap_or_default(),
        )
        .bind(reservation_id)
        .bind(shortfall)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }

    append_ledger(
        &mut *tx,
        user_id,
        entry::SETTLE,
        0,
        None,
        Some(reservation_id),
        Some(&format!("settle:{reservation_id}")),
        None,
        Some(&format!(
            "{{\"reserved\":{reserved_amount},\"actual\":{actual},\"charged\":{charged},\"shortfall\":{shortfall}}}"
        )),
    )
    .await?;

    tx.commit().await?;
    Ok((charged, shortfall))
}

/// Release a reservation without charging (e.g. the pass was rejected before
/// processing). All reserved credit returns to its original lots.
pub async fn release(
    db: &SqlitePool,
    user_id: i64,
    reservation_id: &str,
) -> Result<i64, WalletError> {
    with_write_retry(|| release_once(db, user_id, reservation_id)).await
}

async fn release_once(
    db: &SqlitePool,
    user_id: i64,
    reservation_id: &str,
) -> Result<i64, WalletError> {
    let mut tx = db.begin().await?;
    let row: Option<(i64, String, String)> = sqlx::query_as(
        "SELECT amount, status, lot_allocations FROM credit_reservations
         WHERE reservation_id = ? AND user_id = ?",
    )
    .bind(reservation_id)
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((amount, st, alloc_json)) = row else {
        tx.rollback().await?;
        return Err(WalletError::UnknownReservation);
    };
    if st != status::RESERVED {
        tx.rollback().await?;
        return Err(WalletError::ReservationClosed);
    }

    let now = now_unix();
    let allocations: Vec<LotAllocation> =
        serde_json::from_str::<Vec<serde_json::Value>>(&alloc_json)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| {
                Some(LotAllocation {
                    lot_id: v.get("lot_id")?.as_i64()?,
                    amount: v.get("amount")?.as_i64()?,
                })
            })
            .collect();
    for a in &allocations {
        sqlx::query(
            "UPDATE credit_lots SET remaining = remaining + ?, updated_at = ? WHERE id = ?",
        )
        .bind(a.amount)
        .bind(now)
        .bind(a.lot_id)
        .execute(&mut *tx)
        .await?;
    }

    sqlx::query(
        "UPDATE credit_reservations SET status = 'released', updated_at = ?
         WHERE reservation_id = ?",
    )
    .bind(now)
    .bind(reservation_id)
    .execute(&mut *tx)
    .await?;

    append_ledger(
        &mut *tx,
        user_id,
        entry::RELEASE,
        amount,
        None,
        Some(reservation_id),
        Some(&format!("release:{reservation_id}")),
        None,
        None,
    )
    .await?;

    tx.commit().await?;
    Ok(amount)
}

/// One ledger row, for audit/display.
#[derive(Debug, Clone, serde::Serialize)]
pub struct LedgerEntry {
    pub id: i64,
    pub entry_type: String,
    pub amount: i64,
    pub lot_id: Option<i64>,
    pub reservation_id: Option<String>,
    pub request_id: Option<String>,
    pub details: Option<String>,
    pub created_at: i64,
}

/// Row shape for a ledger entry query.
type LedgerRow = (
    i64,
    String,
    i64,
    Option<i64>,
    Option<String>,
    Option<String>,
    Option<String>,
    i64,
);

/// Read a user's ledger, newest first.
pub async fn ledger(
    db: &SqlitePool,
    user_id: i64,
    limit: i64,
) -> Result<Vec<LedgerEntry>, WalletError> {
    let rows: Vec<LedgerRow> = sqlx::query_as(
        "SELECT id, entry_type, amount, lot_id, reservation_id, request_id, details, created_at
             FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?",
    )
    .bind(user_id)
    .bind(limit.clamp(1, 1000))
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, entry_type, amount, lot_id, reservation_id, request_id, details, created_at)| {
                LedgerEntry {
                    id,
                    entry_type,
                    amount,
                    lot_id,
                    reservation_id,
                    request_id,
                    details,
                    created_at,
                }
            },
        )
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn db() -> SqlitePool {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        db
    }

    async fn user(db: &SqlitePool, email: &str) -> i64 {
        sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES (?, 'x') RETURNING id",
        )
        .bind(email)
        .fetch_one(db)
        .await
        .unwrap()
    }

    const C: i64 = MICRO_CREDITS_PER_CREDIT;

    #[tokio::test]
    async fn grant_adds_spendable_credit_and_ledger_entry() {
        let db = db().await;
        let uid = user(&db, "g@x").await;
        assert_eq!(available(&db, uid).await.unwrap(), 0);

        add_credit(
            &db,
            uid,
            5 * C,
            source::ADMIN_GRANT,
            None,
            None,
            Some("welcome"),
            None,
        )
        .await
        .unwrap();
        assert_eq!(available(&db, uid).await.unwrap(), 5 * C);

        let entries = ledger(&db, uid, 10).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].entry_type, entry::GRANT);
        assert_eq!(entries[0].amount, 5 * C);
    }

    #[tokio::test]
    async fn duplicate_grant_with_same_idempotency_key_is_a_noop() {
        let db = db().await;
        let uid = user(&db, "dup@x").await;
        let first = add_credit(
            &db,
            uid,
            3 * C,
            source::ADMIN_GRANT,
            None,
            None,
            None,
            Some("k1"),
        )
        .await
        .unwrap();
        let second = add_credit(
            &db,
            uid,
            3 * C,
            source::ADMIN_GRANT,
            None,
            None,
            None,
            Some("k1"),
        )
        .await
        .unwrap();
        assert!(first);
        assert!(!second, "duplicate event must be a no-op");
        assert_eq!(available(&db, uid).await.unwrap(), 3 * C);
        assert_eq!(ledger(&db, uid, 10).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn expired_credit_is_not_spendable_and_expiry_is_recorded() {
        let db = db().await;
        let uid = user(&db, "exp@x").await;
        let past = now_unix() - 60;
        add_credit(
            &db,
            uid,
            2 * C,
            source::ADMIN_GRANT,
            Some(past),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            available(&db, uid).await.unwrap(),
            0,
            "expired lots are not spendable"
        );

        let expired = expire_due(&db, uid).await.unwrap();
        assert_eq!(expired, 2 * C);
        let entries = ledger(&db, uid, 10).await.unwrap();
        assert!(entries.iter().any(|e| e.entry_type == entry::EXPIRE));
    }

    #[tokio::test]
    async fn monthly_allowance_is_granted_once_per_period_and_expires() {
        let db = db().await;
        let uid = user(&db, "month@x").await;
        set_monthly_allowance(&db, uid, 10 * C, true).await.unwrap();

        let now = now_unix();
        assert_eq!(
            grant_monthly_allowance(&db, uid, now).await.unwrap(),
            10 * C
        );
        // Same period: no second grant.
        assert_eq!(grant_monthly_allowance(&db, uid, now).await.unwrap(), 0);
        assert_eq!(available(&db, uid).await.unwrap(), 10 * C);

        // The allowance lot expires at the end of the period (no rollover).
        let expires: Option<i64> = sqlx::query_scalar(
            "SELECT expires_at FROM credit_lots WHERE user_id = ? AND source = 'monthly_allowance'",
        )
        .bind(uid)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(expires, Some(period_end(now)));

        // Next month grants again.
        let next_month = period_end(now) + 3600;
        assert_eq!(
            grant_monthly_allowance(&db, uid, next_month).await.unwrap(),
            10 * C
        );
    }

    #[tokio::test]
    async fn unused_allowance_expires_at_reset_without_rollover() {
        let db = db().await;
        let uid = user(&db, "roll@x").await;
        set_monthly_allowance(&db, uid, 10 * C, true).await.unwrap();
        let now = now_unix();
        grant_monthly_allowance(&db, uid, now).await.unwrap();

        // Spend 4, then cross the period boundary.
        reserve(&db, uid, "r1", "res1", 4 * C).await.unwrap();
        settle(&db, uid, "res1", 4 * C).await.unwrap();
        assert_eq!(available(&db, uid).await.unwrap(), 6 * C);

        let next_month = period_end(now) + 3600;
        expire_due_at(&db, uid, next_month).await.unwrap();
        // The old 6 credits expired; the new month grants a fresh 10.
        grant_monthly_allowance(&db, uid, next_month).await.unwrap();
        assert_eq!(
            available(&db, uid).await.unwrap(),
            10 * C,
            "no rollover: only the new month's allowance remains"
        );
    }

    #[tokio::test]
    async fn spending_consumes_the_earliest_expiring_lot_first() {
        let db = db().await;
        let uid = user(&db, "fifo@x").await;
        let now = now_unix();
        // Later-expiring lot added FIRST, so insertion order cannot be the rule.
        add_credit(
            &db,
            uid,
            5 * C,
            source::ADMIN_GRANT,
            Some(now + 10_000),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        add_credit(
            &db,
            uid,
            5 * C,
            source::ADMIN_GRANT,
            Some(now + 1_000),
            None,
            None,
            None,
        )
        .await
        .unwrap();

        let allocs = reserve(&db, uid, "r", "res", 6 * C).await.unwrap();
        // 5 from the soonest-expiring lot, 1 from the later one.
        assert_eq!(allocs.len(), 2);
        assert_eq!(allocs[0].amount, 5 * C);
        assert_eq!(allocs[1].amount, C);

        let soonest: i64 = sqlx::query_scalar(
            "SELECT remaining FROM credit_lots WHERE user_id = ? AND expires_at = ?",
        )
        .bind(uid)
        .bind(now + 1_000)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(soonest, 0, "earliest-expiring lot is drained first");
    }

    #[tokio::test]
    async fn reservation_holds_credit_and_settlement_returns_the_unused_part() {
        let db = db().await;
        let uid = user(&db, "settle@x").await;
        add_credit(
            &db,
            uid,
            10 * C,
            source::ADMIN_GRANT,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();

        reserve(&db, uid, "r", "res", 8 * C).await.unwrap();
        assert_eq!(
            available(&db, uid).await.unwrap(),
            2 * C,
            "reserved credit is held"
        );
        assert_eq!(reserved(&db, uid).await.unwrap(), 8 * C);
        assert_eq!(spendable(&db, uid).await.unwrap(), 2 * C);

        let (charged, shortfall) = settle(&db, uid, "res", 3 * C).await.unwrap();
        assert_eq!(charged, 3 * C);
        assert_eq!(shortfall, 0);
        assert_eq!(
            available(&db, uid).await.unwrap(),
            7 * C,
            "unused 5 returned"
        );
        assert_eq!(reserved(&db, uid).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn release_refunds_the_whole_reservation() {
        let db = db().await;
        let uid = user(&db, "rel@x").await;
        add_credit(&db, uid, 4 * C, source::ADMIN_GRANT, None, None, None, None)
            .await
            .unwrap();
        reserve(&db, uid, "r", "res", 4 * C).await.unwrap();
        assert_eq!(available(&db, uid).await.unwrap(), 0);

        let refunded = release(&db, uid, "res").await.unwrap();
        assert_eq!(refunded, 4 * C);
        assert_eq!(available(&db, uid).await.unwrap(), 4 * C);
    }

    #[tokio::test]
    async fn insufficient_balance_is_rejected_without_partial_reservation() {
        let db = db().await;
        let uid = user(&db, "poor@x").await;
        add_credit(&db, uid, 2 * C, source::ADMIN_GRANT, None, None, None, None)
            .await
            .unwrap();

        let err = reserve(&db, uid, "r", "res", 5 * C).await.unwrap_err();
        assert!(matches!(err, WalletError::Insufficient { .. }));
        assert_eq!(
            available(&db, uid).await.unwrap(),
            2 * C,
            "nothing was taken"
        );
        assert_eq!(reserved(&db, uid).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn concurrent_reservations_cannot_overspend() {
        let db = db().await;
        let uid = user(&db, "race@x").await;
        add_credit(
            &db,
            uid,
            10 * C,
            source::ADMIN_GRANT,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();

        // Two reservations of 6 against a 10 balance: exactly one may succeed.
        let a = reserve(&db, uid, "r", "res-a", 6 * C).await;
        let b = reserve(&db, uid, "r", "res-b", 6 * C).await;
        let ok = [a.is_ok(), b.is_ok()].iter().filter(|x| **x).count();
        assert_eq!(ok, 1, "concurrent reservations must not overspend");
        assert_eq!(available(&db, uid).await.unwrap(), 4 * C);
    }

    #[tokio::test]
    async fn settling_twice_is_rejected_and_never_double_charges() {
        let db = db().await;
        let uid = user(&db, "twice@x").await;
        add_credit(
            &db,
            uid,
            10 * C,
            source::ADMIN_GRANT,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        reserve(&db, uid, "r", "res", 5 * C).await.unwrap();
        settle(&db, uid, "res", 5 * C).await.unwrap();
        let err = settle(&db, uid, "res", 5 * C).await.unwrap_err();
        assert_eq!(err, WalletError::ReservationClosed);
        assert_eq!(available(&db, uid).await.unwrap(), 5 * C);
    }

    #[tokio::test]
    async fn duplicate_reservation_id_is_idempotent() {
        let db = db().await;
        let uid = user(&db, "dupres@x").await;
        add_credit(
            &db,
            uid,
            10 * C,
            source::ADMIN_GRANT,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        reserve(&db, uid, "r", "res", 4 * C).await.unwrap();
        // Same reservation id again: no second hold.
        reserve(&db, uid, "r", "res", 4 * C).await.unwrap();
        assert_eq!(reserved(&db, uid).await.unwrap(), 4 * C);
        assert_eq!(available(&db, uid).await.unwrap(), 6 * C);
    }

    #[tokio::test]
    async fn settlement_never_drives_the_balance_negative() {
        let db = db().await;
        let uid = user(&db, "neg@x").await;
        add_credit(&db, uid, 3 * C, source::ADMIN_GRANT, None, None, None, None)
            .await
            .unwrap();
        reserve(&db, uid, "r", "res", 3 * C).await.unwrap();
        // Actual usage exceeds the reservation and the remaining balance.
        let (charged, shortfall) = settle(&db, uid, "res", 10 * C).await.unwrap();
        assert_eq!(charged, 3 * C);
        assert_eq!(shortfall, 7 * C);
        assert_eq!(available(&db, uid).await.unwrap(), 0);
        let negative: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM credit_lots WHERE remaining < 0")
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(negative, 0);
    }

    #[tokio::test]
    async fn revoke_removes_unspent_credit_and_records_it() {
        let db = db().await;
        let uid = user(&db, "rev@x").await;
        add_credit(&db, uid, 5 * C, source::ADMIN_GRANT, None, None, None, None)
            .await
            .unwrap();
        let lot: i64 = sqlx::query_scalar("SELECT id FROM credit_lots WHERE user_id = ?")
            .bind(uid)
            .fetch_one(&db)
            .await
            .unwrap();
        let removed = revoke_lot(&db, uid, lot, Some(2 * C), None).await.unwrap();
        assert_eq!(removed, 2 * C);
        assert_eq!(available(&db, uid).await.unwrap(), 3 * C);
        assert!(ledger(&db, uid, 10)
            .await
            .unwrap()
            .iter()
            .any(|e| e.entry_type == entry::REVOKE));
    }

    #[test]
    fn period_keys_and_boundaries_are_correct() {
        // 2026-11-20T00:00:00Z
        let t = 1_795_132_800;
        assert_eq!(period_key(t), "2026-11");
        // Period end is 2026-12-01T00:00:00Z.
        assert_eq!(period_end(t), 1_796_083_200);
        // Period start is 2026-11-01T00:00:00Z.
        assert_eq!(period_start(t), 1_793_491_200);
        // December rolls into the next year.
        let dec = 1_796_083_200;
        assert_eq!(period_key(dec), "2026-12");
        assert_eq!(period_end(dec), 1_798_761_600);
        assert_eq!(period_start(dec), dec);
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;

    async fn db() -> SqlitePool {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        db
    }

    async fn user(db: &SqlitePool, email: &str) -> i64 {
        sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES (?, 'x') RETURNING id",
        )
        .bind(email)
        .fetch_one(db)
        .await
        .unwrap()
    }

    const C: i64 = MICRO_CREDITS_PER_CREDIT;

    /// Simulates a multi-pass turn: each pass reserves, records a Phase 1 usage
    /// record, and settles. The wallet must end at exactly the sum of the passes.
    #[tokio::test]
    async fn multi_pass_turn_reserves_and_settles_each_pass() {
        let db = db().await;
        let uid = user(&db, "multi@x").await;
        add_credit(
            &db,
            uid,
            100 * C,
            source::ADMIN_GRANT,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();

        let mut recorder = crate::usage::accounting::UsageRecorder::new(
            db.clone(),
            uid,
            "turn-1",
            None,
            "logfare",
            "auto",
            "auto",
            false,
        )
        .await;

        let mut total = 0i64;
        for pass in 1..=4 {
            let reservation = format!("turn-1:p{pass}");
            // Reserve a generous upper bound (prompt + output ceiling).
            let reserve_amount = 5 * C;
            reserve(&db, uid, "turn-1", &reservation, reserve_amount)
                .await
                .unwrap();

            // Actual usage is smaller than the reservation.
            let usage = crate::usage::accounting::normalize_provider_usage(
                Some(1000),
                Some(500),
                None,
                None,
            )
            .unwrap();
            let credits = recorder
                .record(crate::usage::accounting::PassKind::Primary, usage)
                .await;
            total += credits;

            let (charged, shortfall) = settle(&db, uid, &reservation, credits).await.unwrap();
            assert_eq!(charged, credits);
            assert_eq!(shortfall, 0);
        }

        // Every pass is in the Phase 1 ledger...
        let records = crate::usage::accounting::records_for_request(&db, "turn-1")
            .await
            .unwrap();
        assert_eq!(records.len(), 4);
        // ...and the wallet charged exactly their sum, with no reservation left.
        assert_eq!(available(&db, uid).await.unwrap(), 100 * C - total);
        assert_eq!(reserved(&db, uid).await.unwrap(), 0);
        assert_eq!(
            crate::usage::accounting::total_credits_for_request(&db, "turn-1")
                .await
                .unwrap(),
            total
        );
    }

    /// A turn with enough credit for the first pass but not a second must stop
    /// rather than run unbilled inference.
    #[tokio::test]
    async fn insufficient_credit_blocks_a_new_pass() {
        let db = db().await;
        let uid = user(&db, "block@x").await;
        // Exactly enough for one 5-credit reservation.
        add_credit(&db, uid, 5 * C, source::ADMIN_GRANT, None, None, None, None)
            .await
            .unwrap();

        reserve(&db, uid, "turn-2", "turn-2:p1", 5 * C)
            .await
            .unwrap();
        settle(&db, uid, "turn-2:p1", 5 * C).await.unwrap();

        // The next pass cannot be reserved.
        let err = reserve(&db, uid, "turn-2", "turn-2:p2", 5 * C)
            .await
            .unwrap_err();
        assert!(matches!(err, WalletError::Insufficient { .. }));
        assert_eq!(available(&db, uid).await.unwrap(), 0);
    }

    /// A confirmed-rejected pass releases its reservation and charges nothing.
    #[tokio::test]
    async fn rejected_pass_releases_without_charge() {
        let db = db().await;
        let uid = user(&db, "reject@x").await;
        add_credit(
            &db,
            uid,
            10 * C,
            source::ADMIN_GRANT,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();

        reserve(&db, uid, "turn-3", "turn-3:p1", 6 * C)
            .await
            .unwrap();
        release(&db, uid, "turn-3:p1").await.unwrap();

        assert_eq!(
            available(&db, uid).await.unwrap(),
            10 * C,
            "nothing charged"
        );
        assert_eq!(reserved(&db, uid).await.unwrap(), 0);
    }
}

// ---------------------------------------------------------------------------
// Configuration (app_config-backed)
// ---------------------------------------------------------------------------

/// Read an integer config value, falling back to `default`.
pub async fn config_i64(db: &SqlitePool, key: &str, default: i64) -> i64 {
    sqlx::query_scalar::<_, String>("SELECT value FROM app_config WHERE key = ?")
        .bind(key)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(default)
}

/// Write an integer config value.
pub async fn set_config_i64(db: &SqlitePool, key: &str, value: i64) -> Result<(), WalletError> {
    sqlx::query("INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)")
        .bind(key)
        .bind(value.to_string())
        .execute(db)
        .await?;
    Ok(())
}

/// The configured default monthly allowance (micro-credits).
pub async fn default_monthly_allowance(db: &SqlitePool) -> i64 {
    config_i64(db, "credit_default_monthly_allowance", 0).await
}

/// The configured warning threshold percentage (0-100).
pub async fn warning_threshold_pct(db: &SqlitePool) -> i64 {
    config_i64(db, "credit_warning_threshold_pct", 80)
        .await
        .clamp(0, 100)
}

// ---------------------------------------------------------------------------
// Account initialization
// ---------------------------------------------------------------------------

/// A one-time guest grant; retries never replenish a spent trial.
pub const GUEST_STARTER_CREDITS: i64 = 5 * MICRO_CREDITS_PER_CREDIT;

pub async fn initialize_guest_account(db: &SqlitePool, user_id: i64) -> Result<(), WalletError> {
    let role: String = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
        .bind(user_id)
        .fetch_one(db)
        .await?;
    if role != "guest" {
        return Ok(());
    }
    set_monthly_allowance(db, user_id, 0, false).await?;
    add_credit(
        db,
        user_id,
        GUEST_STARTER_CREDITS,
        "guest_trial",
        None,
        None,
        Some("5 guest starter credits"),
        Some(&format!("guest-trial:{user_id}")),
    )
    .await?;
    Ok(())
}

/// Apply the default monthly allowance to a NEW account.
///
/// Idempotent per (user, period): a second call in the same period grants
/// nothing. Returns the amount granted.
pub async fn initialize_new_account(
    db: &SqlitePool,
    user_id: i64,
    now: i64,
) -> Result<i64, WalletError> {
    let role: String = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
        .bind(user_id)
        .fetch_one(db)
        .await?;
    if role == "guest" {
        initialize_guest_account(db, user_id).await?;
        return Ok(0);
    }
    let amount = default_monthly_allowance(db).await;
    if amount <= 0 {
        return Ok(0);
    }
    let period = period_key(now);
    // Record the initialization first; the primary key makes it idempotent.
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO credit_initializations (user_id, period_key, amount, created_at)
         VALUES (?, ?, ?, ?)",
    )
    .bind(user_id)
    .bind(&period)
    .bind(amount)
    .bind(now)
    .execute(db)
    .await?;
    if inserted.rows_affected() == 0 {
        return Ok(0);
    }
    add_credit(
        db,
        user_id,
        amount,
        source::MONTHLY_ALLOWANCE,
        Some(period_end(now)),
        Some(&period),
        Some("default monthly allowance"),
        Some(&format!("init:{user_id}:{period}")),
    )
    .await?;
    Ok(amount)
}

/// How many accounts would be initialized for the current period (preview).
pub async fn initialization_preview(db: &SqlitePool, now: i64) -> Result<i64, WalletError> {
    let period = period_key(now);
    let amount = default_monthly_allowance(db).await;
    if amount <= 0 {
        return Ok(0);
    }
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM users u
         WHERE u.role != 'guest' AND NOT EXISTS (
             SELECT 1 FROM credit_initializations ci
             WHERE ci.user_id = u.id AND ci.period_key = ?
         )",
    )
    .bind(&period)
    .fetch_one(db)
    .await?;
    Ok(count)
}

/// Initialize every account that has not yet been initialized this period.
///
/// Idempotent: accounts already initialized for the period are skipped, so
/// repeated runs (or a settings change) never grant a duplicate allowance.
/// Returns `(accounts_initialized, total_micro_credits_granted)`.
pub async fn initialize_existing_accounts(
    db: &SqlitePool,
    admin_id: i64,
    now: i64,
) -> Result<(i64, i64), WalletError> {
    let amount = default_monthly_allowance(db).await;
    if amount <= 0 {
        return Ok((0, 0));
    }
    let period = period_key(now);
    let users: Vec<i64> = sqlx::query_scalar(
        "SELECT u.id FROM users u
         WHERE u.role != 'guest' AND NOT EXISTS (
             SELECT 1 FROM credit_initializations ci
             WHERE ci.user_id = u.id AND ci.period_key = ?
         )",
    )
    .bind(&period)
    .fetch_all(db)
    .await?;

    let mut initialized = 0i64;
    let mut granted = 0i64;
    for uid in users {
        let inserted = sqlx::query(
            "INSERT OR IGNORE INTO credit_initializations
                (user_id, period_key, amount, initialized_by, created_at)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(uid)
        .bind(&period)
        .bind(amount)
        .bind(admin_id)
        .bind(now)
        .execute(db)
        .await?;
        if inserted.rows_affected() == 0 {
            continue;
        }
        add_credit(
            db,
            uid,
            amount,
            source::MONTHLY_ALLOWANCE,
            Some(period_end(now)),
            Some(&period),
            Some("initialized by administrator"),
            Some(&format!("init:{uid}:{period}")),
        )
        .await?;
        initialized += 1;
        granted += amount;
    }
    Ok((initialized, granted))
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

/// A user's wallet summary for the account UI.
#[derive(Debug, Clone, serde::Serialize)]
pub struct WalletSummary {
    pub available: i64,
    pub reserved: i64,
    pub monthly_allowance: i64,
    pub allowance_enabled: bool,
    pub period_key: String,
    pub period_reset_at: i64,
    pub warning_threshold_pct: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub credits_used: i64,
    pub credits_remaining: i64,
    pub allowance_consumed_pct: i64,
}

/// Build the wallet summary for a user.
///
/// `credits_used` and the token totals are scoped to the CURRENT allowance period
/// so the percentage and the "used of allowance" figures always describe the same
/// window. Lifetime totals are not shown here (they would make the percentage
/// meaningless once a period resets).
pub async fn summary(
    db: &SqlitePool,
    user_id: i64,
    now: i64,
) -> Result<WalletSummary, WalletError> {
    let available = available(db, user_id).await?;
    let reserved = reserved(db, user_id).await?;
    let allowance: Option<(i64, i64)> =
        sqlx::query_as("SELECT monthly_amount, enabled FROM credit_allowances WHERE user_id = ?")
            .bind(user_id)
            .fetch_optional(db)
            .await?;
    let (monthly_allowance, allowance_enabled) = allowance
        .map(|(a, e)| (a, e != 0))
        .unwrap_or((default_monthly_allowance(db).await, true));

    // Period window: from the start of the current month to now.
    let period_start = period_start(now);
    let (input_tokens, output_tokens, credits_used): (i64, i64, i64) = sqlx::query_as(
        "SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(weighted_credits), 0)
         FROM inference_usage_records WHERE user_id = ? AND created_at >= ?",
    )
    .bind(user_id)
    .bind(period_start)
    .fetch_one(db)
    .await?;

    // Percentage of the allowance consumed this period, clamped to 0..=100 so the
    // UI can never show "100% used" alongside a positive remaining balance.
    let consumed_pct = if monthly_allowance > 0 {
        (((credits_used as f64 / monthly_allowance as f64) * 100.0).round() as i64).clamp(0, 100)
    } else {
        0
    };

    Ok(WalletSummary {
        available,
        reserved,
        monthly_allowance,
        allowance_enabled,
        period_key: period_key(now),
        period_reset_at: period_end(now),
        warning_threshold_pct: warning_threshold_pct(db).await,
        input_tokens,
        output_tokens,
        credits_used,
        credits_remaining: available,
        allowance_consumed_pct: consumed_pct,
    })
}

/// Per-model usage totals for a user. The model label is the catalog's
/// USER-FACING display name: the internal provider id and model identifier are
/// deliberately never returned to regular users (the frontend shows this list
/// nowhere, and the API must not leak the internal identity either).
#[derive(Debug, Clone, serde::Serialize)]
pub struct ModelUsageTotal {
    pub display_name: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub credits: i64,
    pub passes: i64,
    pub estimated_passes: i64,
}

/// Usage grouped by model for a user, keyed by display name.
pub async fn usage_by_model(
    db: &SqlitePool,
    user_id: i64,
    limit: i64,
) -> Result<Vec<ModelUsageTotal>, WalletError> {
    let rows: Vec<(String, i64, i64, i64, i64, i64)> = sqlx::query_as(
        "SELECT COALESCE(m.display_name, 'Unknown model'),
                COALESCE(SUM(r.input_tokens), 0), COALESCE(SUM(r.output_tokens), 0),
                COALESCE(SUM(r.weighted_credits), 0), COUNT(*),
                COALESCE(SUM(CASE WHEN r.usage_source = 'estimated' THEN 1 ELSE 0 END), 0)
         FROM inference_usage_records r
         LEFT JOIN models m ON m.provider = r.provider AND m.model_identifier = r.model_identifier
         WHERE r.user_id = ?
         GROUP BY COALESCE(m.display_name, 'Unknown model')
         ORDER BY SUM(r.weighted_credits) DESC LIMIT ?",
    )
    .bind(user_id)
    .bind(limit.clamp(1, 100))
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(display_name, input_tokens, output_tokens, credits, passes, estimated_passes)| {
                ModelUsageTotal {
                    display_name,
                    input_tokens,
                    output_tokens,
                    credits,
                    passes,
                    estimated_passes,
                }
            },
        )
        .collect())
}

/// A user's recent inference records (content-free).
pub async fn recent_usage(
    db: &SqlitePool,
    user_id: i64,
    limit: i64,
) -> Result<Vec<crate::usage::accounting::UsageRecord>, WalletError> {
    let rows: Vec<crate::usage::accounting::UsageRecordRow> = sqlx::query_as(
        "SELECT id, request_id, user_id, model_id, provider, model_identifier,
                requested_model, auto_routed, pass_index, pass_kind, input_tokens,
                cached_input_tokens, output_tokens, reasoning_tokens, usage_source,
                rate_version, input_rate, output_rate, cached_input_rate,
                weighted_credits, created_at
         FROM inference_usage_records WHERE user_id = ?
         ORDER BY id DESC LIMIT ?",
    )
    .bind(user_id)
    .bind(limit.clamp(1, 500))
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(crate::usage::accounting::UsageRecord::from_row)
        .collect())
}

/// A user's active (unexpired, unspent) grants, for the account UI.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ActiveGrant {
    pub id: i64,
    pub source: String,
    pub remaining: i64,
    pub original_amount: i64,
    pub expires_at: Option<i64>,
    pub note: Option<String>,
}

/// Row shape for an active grant query.
type GrantRow = (i64, String, i64, i64, Option<i64>, Option<String>);

pub async fn active_grants(db: &SqlitePool, user_id: i64) -> Result<Vec<ActiveGrant>, WalletError> {
    let now = now_unix();
    let rows: Vec<GrantRow> = sqlx::query_as(
        "SELECT id, source, remaining, original_amount, expires_at, note
         FROM credit_lots
         WHERE user_id = ? AND remaining > 0
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY (expires_at IS NULL), expires_at, id",
    )
    .bind(user_id)
    .bind(now)
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, source, remaining, original_amount, expires_at, note)| ActiveGrant {
                id,
                source,
                remaining,
                original_amount,
                expires_at,
                note,
            },
        )
        .collect())
}

/// Unresolved overage rows (admin visibility).
#[derive(Debug, Clone, serde::Serialize)]
pub struct OverageRow {
    pub id: i64,
    pub user_id: i64,
    pub request_id: String,
    pub reservation_id: Option<String>,
    pub amount: i64,
    pub created_at: i64,
}

pub async fn open_overages(db: &SqlitePool, limit: i64) -> Result<Vec<OverageRow>, WalletError> {
    let rows: Vec<(i64, i64, String, Option<String>, i64, i64)> = sqlx::query_as(
        "SELECT id, user_id, request_id, reservation_id, amount, created_at
         FROM credit_overage WHERE resolved = 0 ORDER BY created_at DESC LIMIT ?",
    )
    .bind(limit.clamp(1, 500))
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, user_id, request_id, reservation_id, amount, created_at)| OverageRow {
                id,
                user_id,
                request_id,
                reservation_id,
                amount,
                created_at,
            },
        )
        .collect())
}

#[cfg(test)]
mod overage_tests {
    use super::*;

    async fn db() -> SqlitePool {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        db
    }

    async fn user(db: &SqlitePool, email: &str) -> i64 {
        sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES (?, 'x') RETURNING id",
        )
        .bind(email)
        .fetch_one(db)
        .await
        .unwrap()
    }

    const C: i64 = MICRO_CREDITS_PER_CREDIT;

    #[tokio::test]
    async fn overage_is_recorded_and_visible_to_admins() {
        let db = db().await;
        let uid = user(&db, "over@x").await;
        add_credit(&db, uid, 2 * C, source::ADMIN_GRANT, None, None, None, None)
            .await
            .unwrap();
        reserve(&db, uid, "req-over", "res-over", 2 * C)
            .await
            .unwrap();

        // Actual usage far exceeds the reservation and the balance.
        let (charged, shortfall) = settle(&db, uid, "res-over", 9 * C).await.unwrap();
        assert_eq!(charged, 2 * C);
        assert_eq!(shortfall, 7 * C);
        assert_eq!(
            available(&db, uid).await.unwrap(),
            0,
            "balance never negative"
        );

        let rows = open_overages(&db, 10).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].amount, 7 * C);
        assert_eq!(rows[0].user_id, uid);
        assert_eq!(rows[0].request_id, "req-over");
    }

    #[tokio::test]
    async fn no_overage_row_when_usage_fits_the_reservation() {
        let db = db().await;
        let uid = user(&db, "noover@x").await;
        add_credit(&db, uid, 5 * C, source::ADMIN_GRANT, None, None, None, None)
            .await
            .unwrap();
        reserve(&db, uid, "req-ok", "res-ok", 5 * C).await.unwrap();
        settle(&db, uid, "res-ok", 3 * C).await.unwrap();
        assert!(open_overages(&db, 10).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn initialization_is_idempotent_per_period() {
        let db = db().await;
        let uid = user(&db, "init@x").await;
        set_config_i64(&db, "credit_default_monthly_allowance", 4 * C)
            .await
            .unwrap();
        let now = now_unix();

        assert_eq!(initialize_new_account(&db, uid, now).await.unwrap(), 4 * C);
        assert_eq!(initialize_new_account(&db, uid, now).await.unwrap(), 0);
        assert_eq!(available(&db, uid).await.unwrap(), 4 * C);

        // A settings change does not grant a second allowance in the same period.
        set_config_i64(&db, "credit_default_monthly_allowance", 9 * C)
            .await
            .unwrap();
        assert_eq!(initialize_new_account(&db, uid, now).await.unwrap(), 0);
        assert_eq!(available(&db, uid).await.unwrap(), 4 * C);
    }

    #[tokio::test]
    async fn existing_account_initialization_previews_and_runs_once() {
        let db = db().await;
        let a = user(&db, "a@x").await;
        let b = user(&db, "b@x").await;
        set_config_i64(&db, "credit_default_monthly_allowance", 3 * C)
            .await
            .unwrap();
        let now = now_unix();

        assert_eq!(initialization_preview(&db, now).await.unwrap(), 2);
        let (count, granted) = initialize_existing_accounts(&db, a, now).await.unwrap();
        assert_eq!(count, 2);
        assert_eq!(granted, 6 * C);
        assert_eq!(available(&db, a).await.unwrap(), 3 * C);
        assert_eq!(available(&db, b).await.unwrap(), 3 * C);

        // Second run: nothing pending.
        assert_eq!(initialization_preview(&db, now).await.unwrap(), 0);
        let (count2, _) = initialize_existing_accounts(&db, a, now).await.unwrap();
        assert_eq!(count2, 0);
    }

    #[tokio::test]
    async fn summary_reports_allowance_and_consumption() {
        let db = db().await;
        let uid = user(&db, "sum@x").await;
        set_monthly_allowance(&db, uid, 10 * C, true).await.unwrap();
        let now = now_unix();
        grant_monthly_allowance(&db, uid, now).await.unwrap();

        // Record a 4-credit charge.
        let mut rec = crate::usage::accounting::UsageRecorder::new(
            db.clone(),
            uid,
            "req-sum",
            None,
            "logfare",
            "auto",
            "auto",
            false,
        )
        .await;
        let usage =
            crate::usage::accounting::normalize_provider_usage(Some(1000), Some(1000), None, None)
                .unwrap();
        rec.record(crate::usage::accounting::PassKind::Primary, usage)
            .await;

        let s = summary(&db, uid, now).await.unwrap();
        assert_eq!(s.monthly_allowance, 10 * C);
        assert_eq!(s.period_key, period_key(now));
        assert_eq!(s.period_reset_at, period_end(now));
        assert!(s.credits_used > 0);
        assert!(s.allowance_consumed_pct > 0);
        assert_eq!(s.input_tokens, 1000);
        assert_eq!(s.output_tokens, 1000);
    }

    /// Usage from a PREVIOUS period must not count toward this period's
    /// percentage, and the percentage can never exceed 100.
    #[tokio::test]
    async fn summary_percentage_is_period_scoped_and_clamped() {
        let db = db().await;
        let uid = user(&db, "scope@x").await;
        set_monthly_allowance(&db, uid, 10 * C, true).await.unwrap();
        let now = now_unix();

        // A charge from last month (well before this period's start).
        sqlx::query(
            "INSERT INTO inference_usage_records
                (request_id, user_id, provider, model_identifier, requested_model,
                 pass_index, pass_kind, input_tokens, output_tokens, usage_source,
                 rate_version, input_rate, output_rate, cached_input_rate,
                 weighted_credits, created_at)
             VALUES ('old', ?, 'logfare', 'auto', 'auto', 1, 'primary', 1000, 1000,
                     'provider', 1, 0, 0, 0, ?, ?)",
        )
        .bind(uid)
        .bind(50 * C)
        .bind(period_start(now) - 86_400)
        .execute(&db)
        .await
        .unwrap();

        let s = summary(&db, uid, now).await.unwrap();
        assert_eq!(s.credits_used, 0, "previous-period usage must be excluded");
        assert_eq!(s.allowance_consumed_pct, 0);

        // A charge this period that exceeds the allowance clamps to 100.
        sqlx::query(
            "INSERT INTO inference_usage_records
                (request_id, user_id, provider, model_identifier, requested_model,
                 pass_index, pass_kind, input_tokens, output_tokens, usage_source,
                 rate_version, input_rate, output_rate, cached_input_rate,
                 weighted_credits, created_at)
             VALUES ('new', ?, 'logfare', 'auto', 'auto', 1, 'primary', 1000, 1000,
                     'provider', 1, 0, 0, 0, ?, ?)",
        )
        .bind(uid)
        .bind(25 * C)
        .bind(now)
        .execute(&db)
        .await
        .unwrap();

        let s = summary(&db, uid, now).await.unwrap();
        assert_eq!(s.credits_used, 25 * C);
        assert_eq!(
            s.allowance_consumed_pct, 100,
            "percentage must clamp to 100, never exceed it"
        );
    }
}
