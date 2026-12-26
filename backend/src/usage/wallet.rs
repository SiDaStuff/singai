//! Model-weighted credit wallet (Phase 2).
//!
//! Balances are backed by two tables:
//!
//! * `credit_lots` — spendable credit, one row per source (weekly allowance,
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
    pub const WEEKLY_ALLOWANCE: &str = "weekly_allowance";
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

/// Calendar weeks start on Monday at midnight UTC, including year boundaries.
pub fn period_start(now: i64) -> i64 {
    let days = now.div_euclid(86_400);
    (days - (days + 3).rem_euclid(7)) * 86_400
}

pub fn period_end(now: i64) -> i64 {
    period_start(now) + 7 * 86_400
}

pub fn period_key(now: i64) -> String {
    utc_date(period_start(now))
}

pub fn utc_date(now: i64) -> String {
    // Civil date from days since the Unix epoch.
    let z = now.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

const FIVE_HOURS: i64 = 18_000;

#[derive(Debug, Clone, serde::Serialize)]
pub struct ChatWindow {
    pub limit: i64,
    pub used: i64,
    pub reserved: i64,
    pub remaining: i64,
    pub next_release_at: Option<i64>,
}
impl ChatWindow {
    fn spendable(&self, funds: i64) -> i64 {
        if self.limit > 0 {
            funds.min(self.remaining)
        } else {
            funds
        }
    }
}

/// Settled charges age out individually. Pending holds count immediately,
/// releases do not count. The same query runs within the reservation transaction.
async fn chat_window<'e, E: sqlx::Executor<'e, Database = sqlx::Sqlite>>(
    db: E,
    user_id: i64,
    now: i64,
) -> Result<ChatWindow, WalletError> {
    let (limit, used, reserved, first): (i64, i64, i64, Option<i64>) = sqlx::query_as(
        "SELECT p.five_hour,
            COALESCE(SUM(CASE WHEN r.status='settled' THEN r.settled_amount ELSE 0 END),0),
            COALESCE(SUM(CASE WHEN r.status='reserved' THEN r.amount ELSE 0 END),0),
            MIN(CASE WHEN r.status='settled' AND r.settled_amount>0 THEN r.updated_at END)
         FROM account_credit_limits p LEFT JOIN credit_reservations r ON r.user_id=p.user_id
          AND r.status IN ('reserved','settled') AND r.updated_at>?
         WHERE p.user_id=? GROUP BY p.user_id",
    )
    .bind(now - FIVE_HOURS)
    .bind(user_id)
    .fetch_one(db)
    .await?;
    Ok(ChatWindow {
        limit,
        used,
        reserved,
        remaining: (limit - used - reserved).max(0),
        next_release_at: first.map(|at| at + FIVE_HOURS),
    })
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
    let now = now_unix();
    grant_weekly_allowance(db, user_id, now).await?;
    Ok(chat_window(db, user_id, now)
        .await?
        .spendable(available(db, user_id).await?))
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

/// Add credit as a new lot (admin grant, adjustment, or weekly allowance).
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
        source::WEEKLY_ALLOWANCE => entry::ALLOWANCE,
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

/// Both lazy renewal and administrator initialization use the same transaction.
/// A crash cannot leave a week marked paid with no corresponding lot or ledger.
pub async fn grant_weekly_allowance(
    db: &SqlitePool,
    user_id: i64,
    now: i64,
) -> Result<i64, WalletError> {
    // A crashed process can leave an in-flight pass without a final settlement.
    // Recover its original lots through the usual idempotent ledger path.
    let abandoned: Vec<String> = sqlx::query_scalar(
        "SELECT reservation_id FROM credit_reservations WHERE user_id=? AND status='reserved' AND updated_at<=?"
    ).bind(user_id).bind(now-FIVE_HOURS).fetch_all(db).await?;
    release_open(db, user_id, abandoned).await?;
    grant_for_week(db, user_id, now, None).await
}

pub(super) async fn release_cancelled_passes(
    db: &SqlitePool,
    user_id: i64,
    request_id: &str,
) -> Result<(), WalletError> {
    let ids = sqlx::query_scalar(
        "SELECT reservation_id FROM credit_reservations
         WHERE user_id=? AND request_id=? AND status='reserved'",
    )
    .bind(user_id)
    .bind(request_id)
    .fetch_all(db)
    .await?;
    release_open(db, user_id, ids).await
}

async fn release_open(db: &SqlitePool, user_id: i64, ids: Vec<String>) -> Result<(), WalletError> {
    for id in ids {
        match release(db, user_id, &id).await {
            Ok(_) | Err(WalletError::ReservationClosed) => (),
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

async fn grant_for_week(
    db: &SqlitePool,
    user_id: i64,
    now: i64,
    admin: Option<i64>,
) -> Result<i64, WalletError> {
    let period = period_key(now);
    // Keep the common, already-granted path read-only.
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM account_credit_limits p WHERE user_id=? AND weekly>0
         AND NOT EXISTS (SELECT 1 FROM credit_initializations i WHERE i.user_id=p.user_id AND period_key=?))",
    ).bind(user_id).bind(&period).fetch_one(db).await?;
    if !pending {
        return Ok(0);
    }
    let mut tx = db.begin().await?;
    let amount: Option<i64> = sqlx::query_scalar(
        "INSERT INTO credit_initializations (user_id,period_key,amount,initialized_by,created_at)
        SELECT user_id,?,weekly,?,? FROM account_credit_limits WHERE user_id=? AND weekly>0
        ON CONFLICT(user_id,period_key) DO NOTHING RETURNING amount",
    )
    .bind(&period)
    .bind(admin)
    .bind(now)
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(amount) = amount else {
        tx.rollback().await?;
        return Ok(0);
    };
    let lot: i64 = sqlx::query_scalar(
        "INSERT INTO credit_lots
         (user_id, source, remaining, original_amount, expires_at, period_key, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'weekly allowance', ?, ?) RETURNING id",
    )
    .bind(user_id)
    .bind(source::WEEKLY_ALLOWANCE)
    .bind(amount)
    .bind(amount)
    .bind(period_end(now))
    .bind(&period)
    .bind(now)
    .bind(now)
    .fetch_one(&mut *tx)
    .await?;
    append_ledger(
        &mut *tx,
        user_id,
        entry::ALLOWANCE,
        amount,
        Some(lot),
        None,
        Some(&format!("weekly:{user_id}:{period}")),
        None,
        Some("weekly allowance"),
    )
    .await?;
    tx.commit().await?;
    Ok(amount)
}

/// Set a user's weekly allowance configuration.
pub async fn set_weekly_allowance(
    db: &SqlitePool,
    user_id: i64,
    weekly_amount: i64,
    enabled: bool,
) -> Result<(), WalletError> {
    set_account_limits(db, user_id, Some(weekly_amount.max(0)), enabled, None, None).await
}

/// Replace account overrides together. Absent values inherit their global setting.
pub async fn set_account_limits(
    db: &SqlitePool,
    user_id: i64,
    weekly_amount: Option<i64>,
    enabled: bool,
    five_hour_amount: Option<i64>,
    weekly_images: Option<i64>,
) -> Result<(), WalletError> {
    sqlx::query(
        "INSERT INTO credit_allowances (user_id, weekly_amount, enabled, five_hour_amount, weekly_images, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
            weekly_amount = excluded.weekly_amount,
            enabled = excluded.enabled,
            five_hour_amount = excluded.five_hour_amount,
            weekly_images = excluded.weekly_images,
            updated_at = excluded.updated_at",
    )
    .bind(user_id)
    .bind(weekly_amount)
    .bind(enabled)
    .bind(five_hour_amount)
    .bind(weekly_images)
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
    if amount > 0 {
        grant_weekly_allowance(db, user_id, now_unix()).await?;
    }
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
    let existing: Option<(String, i64)> = sqlx::query_as(
        "SELECT status, amount FROM credit_reservations WHERE reservation_id = ? AND user_id = ?",
    )
    .bind(reservation_id)
    .bind(user_id)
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
    let free = chat_window(&mut *tx, user_id, now).await?.spendable(total);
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
        // Refund the last-drawn lots first so the charge uses expiring funds first.
        for a in allocations.iter().rev() {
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
        let mut need = chat_window(&mut *tx, user_id, now).await?.spendable(excess);
        let above_limit = excess - need;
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
        shortfall = above_limit + need;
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

    #[test]
    fn weeks_reset_at_midnight_utc_across_new_year() {
        let monday = 1_798_416_000; // 2026-12-28 00:00 UTC
        assert_eq!(period_key(monday - 1), "2026-12-21");
        assert_eq!(period_key(monday), "2026-12-28");
        assert_eq!(period_key(monday + 6 * 86400), "2026-12-28");
        assert_eq!(period_key(period_end(monday)), "2027-01-04");
    }

    #[tokio::test]
    async fn rolling_limit_counts_holds_and_actual_charges_once() {
        let db = db().await;
        let uid = user(&db, "rolling@x").await;
        set_weekly_allowance(&db, uid, 50 * C, true).await.unwrap();
        assert_eq!(spendable(&db, uid).await.unwrap(), 10 * C);
        reserve(&db, uid, "req", "partial", 8 * C).await.unwrap();
        assert_eq!(spendable(&db, uid).await.unwrap(), 2 * C);
        assert!(
            matches!(reserve(&db,uid,"req2","rejected",3*C).await, Err(WalletError::Insufficient { available, .. }) if available == 2*C)
        );
        settle(&db, uid, "partial", 3 * C).await.unwrap();
        reserve(&db, uid, "req", "retry", 7 * C).await.unwrap();
        release(&db, uid, "retry").await.unwrap();
        let s = summary(&db, uid, now_unix()).await.unwrap();
        assert_eq!(
            (
                s.weekly_remaining,
                s.credits_remaining,
                s.five_hour.used,
                s.five_hour.reserved
            ),
            (47 * C, 7 * C, 3 * C, 0)
        );
        let first = s.five_hour.next_release_at.unwrap();
        assert_eq!(
            chat_window(&db, uid, first - 1).await.unwrap().remaining,
            7 * C
        );
        assert_eq!(
            chat_window(&db, uid, first).await.unwrap().remaining,
            10 * C
        );
        assert_eq!(s.images.remaining, 10);
    }

    #[tokio::test]
    async fn competing_requests_respect_the_rolling_cap_without_spending_image_credits() {
        let db = db().await;
        let uid = user(&db, "cap@x").await;
        set_config_i64(&db, "credit_default_weekly_allowance", 100 * C)
            .await
            .unwrap();
        set_config_i64(&db, "credit_default_five_hour_allowance", 6 * C)
            .await
            .unwrap();
        let (a, b) = tokio::join!(
            reserve(&db, uid, "a", "a1", 4 * C),
            reserve(&db, uid, "b", "b1", 4 * C)
        );
        assert_ne!(a.is_ok(), b.is_ok());
        let id = if a.is_ok() { "a1" } else { "b1" };
        assert_eq!(settle(&db, uid, id, 8 * C).await.unwrap(), (6 * C, 2 * C));
        let s = summary(&db, uid, now_unix()).await.unwrap();
        assert_eq!(
            (
                s.available,
                s.credits_remaining,
                s.five_hour.remaining,
                s.images.remaining
            ),
            (94 * C, 0, 0, 10)
        );
        let other = user(&db, "other@x").await;
        assert_eq!(spendable(&db, other).await.unwrap(), 6 * C);
    }

    #[tokio::test]
    async fn abandoned_pass_releases_its_hold_once() {
        let db = db().await;
        let uid = user(&db, "abandoned@x").await;
        set_weekly_allowance(&db, uid, 10 * C, true).await.unwrap();
        reserve(&db, uid, "r", "stale", 5 * C).await.unwrap();
        sqlx::query("UPDATE credit_reservations SET updated_at=? WHERE reservation_id='stale'")
            .bind(now_unix() - FIVE_HOURS)
            .execute(&db)
            .await
            .unwrap();
        assert_eq!(spendable(&db, uid).await.unwrap(), 5 * C);
        assert_eq!(
            summary(&db, uid, now_unix())
                .await
                .unwrap()
                .weekly_remaining,
            10 * C
        );
        assert_eq!(reserved(&db, uid).await.unwrap(), 0);
        assert!(matches!(
            release(&db, uid, "stale").await,
            Err(WalletError::ReservationClosed)
        ));
    }

    #[tokio::test]
    async fn partial_settlement_preserves_nonexpiring_grants() {
        let db = db().await;
        let uid = user(&db, "partial@x").await;
        set_account_limits(&db, uid, Some(2 * C), true, Some(5 * C), None)
            .await
            .unwrap();
        add_credit(&db, uid, 3 * C, source::ADMIN_GRANT, None, None, None, None)
            .await
            .unwrap();
        reserve(&db, uid, "r", "split", 5 * C).await.unwrap();
        settle(&db, uid, "split", C).await.unwrap();
        let s = summary(&db, uid, now_unix()).await.unwrap();
        assert_eq!((s.weekly_remaining, s.available), (C, 4 * C));
    }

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
    async fn weekly_allowance_is_granted_once_per_period_and_expires() {
        let db = db().await;
        let uid = user(&db, "week@x").await;
        set_weekly_allowance(&db, uid, 10 * C, true).await.unwrap();

        let now = now_unix();
        assert_eq!(grant_weekly_allowance(&db, uid, now).await.unwrap(), 10 * C);
        // Same period: no second grant.
        assert_eq!(grant_weekly_allowance(&db, uid, now).await.unwrap(), 0);
        assert_eq!(available(&db, uid).await.unwrap(), 10 * C);

        // The allowance lot expires at the end of the period (no rollover).
        let expires: Option<i64> = sqlx::query_scalar(
            "SELECT expires_at FROM credit_lots WHERE user_id = ? AND source = 'weekly_allowance'",
        )
        .bind(uid)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(expires, Some(period_end(now)));

        // Next week grants again.
        let next_week = period_end(now) + 3600;
        assert_eq!(
            grant_weekly_allowance(&db, uid, next_week).await.unwrap(),
            10 * C
        );
    }

    #[tokio::test]
    async fn unused_allowance_expires_at_reset_without_rollover() {
        let db = db().await;
        let uid = user(&db, "roll@x").await;
        set_weekly_allowance(&db, uid, 10 * C, true).await.unwrap();
        let now = now_unix();
        grant_weekly_allowance(&db, uid, now).await.unwrap();

        // Spend 4, then cross the period boundary.
        reserve(&db, uid, "r1", "res1", 4 * C).await.unwrap();
        settle(&db, uid, "res1", 4 * C).await.unwrap();
        assert_eq!(available(&db, uid).await.unwrap(), 6 * C);

        let next_week = period_end(now) + 3600;
        expire_due_at(&db, uid, next_week).await.unwrap();
        // The old 6 credits expired; the new week grants a fresh 10.
        grant_weekly_allowance(&db, uid, next_week).await.unwrap();
        assert_eq!(
            available(&db, uid).await.unwrap(),
            10 * C,
            "no rollover: only the new week's allowance remains"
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
        let monday = 1_795_132_800 - 4 * 86_400; // 2026-11-16 UTC
        assert_eq!(period_key(monday), "2026-11-16");
        assert_eq!(period_start(monday + 604799), monday);
        assert_eq!(period_end(monday + 1), monday + 604800);
        assert_eq!(period_key(monday - 1), "2026-11-09");
        assert_eq!(period_key(1_798_761_600), "2026-12-28");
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

/// The configured default weekly allowance (micro-credits).
pub async fn default_weekly_allowance(db: &SqlitePool) -> i64 {
    config_i64(db, "credit_default_weekly_allowance", 0).await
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
    set_weekly_allowance(db, user_id, 0, false).await?;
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

/// Apply the default weekly allowance to a NEW account.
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
    grant_weekly_allowance(db, user_id, now).await
}

/// Only default-plan users need bulk initialization. An account with a custom
/// plan receives its own amount on first use instead of a second default grant.
async fn pending_default_users(db: &SqlitePool, now: i64) -> Result<Vec<i64>, WalletError> {
    if default_weekly_allowance(db).await <= 0 {
        return Ok(vec![]);
    }
    Ok(sqlx::query_scalar("SELECT u.id FROM users u WHERE u.role!='guest'
        AND NOT EXISTS (SELECT 1 FROM credit_allowances a WHERE a.user_id=u.id AND (a.weekly_amount IS NOT NULL OR NOT a.enabled))
        AND NOT EXISTS (SELECT 1 FROM credit_initializations i WHERE i.user_id=u.id AND i.period_key=?)")
        .bind(period_key(now)).fetch_all(db).await?)
}

pub async fn initialization_preview(db: &SqlitePool, now: i64) -> Result<i64, WalletError> {
    Ok(pending_default_users(db, now).await?.len() as i64)
}

pub async fn initialize_existing_accounts(
    db: &SqlitePool,
    admin_id: i64,
    now: i64,
) -> Result<(i64, i64), WalletError> {
    let mut count = 0;
    let mut granted = 0;
    for uid in pending_default_users(db, now).await? {
        let amount = grant_for_week(db, uid, now, Some(admin_id)).await?;
        if amount > 0 {
            count += 1;
            granted += amount;
        }
    }
    Ok((count, granted))
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

/// A user's wallet summary for the account UI.
#[derive(Debug, Clone, serde::Serialize)]
pub struct WalletSummary {
    pub five_hour: ChatWindow,
    pub images: super::images::ImageBalance,
    pub unlimited: bool,
    pub guest: bool,
    pub weekly_issued: i64,
    pub weekly_remaining: i64,
    pub available: i64,
    pub reserved: i64,
    pub weekly_allowance: i64,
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
    grant_weekly_allowance(db, user_id, now).await?;
    let (weekly_allowance, allowance_enabled, guest): (i64, bool, bool) = sqlx::query_as(
        "SELECT p.weekly, p.enabled, u.role = 'guest' FROM account_credit_limits p
         JOIN users u ON u.id = p.user_id WHERE p.user_id = ?",
    )
    .bind(user_id)
    .fetch_one(db)
    .await?;
    // An administrator may change the next allowance midweek. Keep the
    // denominator for the current meter tied to the amount actually issued.
    let (available, weekly_remaining, weekly_issued): (i64, i64, i64) = sqlx::query_as(
        "SELECT COALESCE(SUM(remaining),0),
                COALESCE(SUM(CASE WHEN source='weekly_allowance' AND period_key=?1 THEN remaining ELSE 0 END),0),
                COALESCE(SUM(CASE WHEN source='weekly_allowance' AND period_key=?1 THEN original_amount ELSE 0 END),0)
         FROM credit_lots WHERE user_id=?2 AND (expires_at IS NULL OR expires_at>?3)"
    ).bind(period_key(now)).bind(user_id).bind(now).fetch_one(db).await?;
    let five_hour = chat_window(db, user_id, now).await?;
    let reserved = five_hour.reserved;
    let images = super::images::balance(db, user_id, now).await?;
    let unlimited = super::is_unlimited(db, user_id).await;
    let period_start = period_start(now);
    let (input_tokens, output_tokens, credits_used): (i64, i64, i64) = sqlx::query_as(
        "SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(weighted_credits), 0)
         FROM inference_usage_records WHERE user_id = ? AND created_at >= ? AND created_at < ?",
    )
    .bind(user_id)
    .bind(period_start)
    .bind(period_end(now))
    .fetch_one(db)
    .await?;

    // Total inference usage also includes requests funded by other grants.
    let consumed_pct = if weekly_issued > 0 {
        (((credits_used as f64 / weekly_issued as f64) * 100.0).round() as i64).clamp(0, 100)
    } else {
        0
    };

    Ok(WalletSummary {
        credits_remaining: five_hour.spendable(available),
        five_hour,
        images,
        unlimited,
        guest,
        weekly_issued,
        weekly_remaining,
        available,
        reserved,
        weekly_allowance,
        allowance_enabled,
        period_key: period_key(now),
        period_reset_at: period_end(now),
        warning_threshold_pct: warning_threshold_pct(db).await,
        input_tokens,
        output_tokens,
        credits_used,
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
        set_config_i64(&db, "credit_default_weekly_allowance", 4 * C)
            .await
            .unwrap();
        let now = now_unix();

        assert_eq!(initialize_new_account(&db, uid, now).await.unwrap(), 4 * C);
        assert_eq!(initialize_new_account(&db, uid, now).await.unwrap(), 0);
        assert_eq!(available(&db, uid).await.unwrap(), 4 * C);

        // A settings change does not grant a second allowance in the same period.
        set_config_i64(&db, "credit_default_weekly_allowance", 9 * C)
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
        set_config_i64(&db, "credit_default_weekly_allowance", 3 * C)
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
        set_weekly_allowance(&db, uid, 10 * C, true).await.unwrap();
        let now = now_unix();
        grant_weekly_allowance(&db, uid, now).await.unwrap();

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
        assert_eq!(s.weekly_allowance, 10 * C);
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
        set_weekly_allowance(&db, uid, 10 * C, true).await.unwrap();
        let now = now_unix();

        // A charge from last week (well before this period's start).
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
