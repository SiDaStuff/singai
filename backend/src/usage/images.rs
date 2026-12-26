//! Image generation, edits and variations share one weekly output count.
//! Only a pending lease is written before contacting the provider. Never keep
//! a database lock open during network I/O. Inspecting an image is free here.
use super::wallet::period_start;
use crate::{auth::now_unix, tools::errors::ToolError};
use sqlx::SqlitePool;

#[derive(Debug, Clone, serde::Serialize)]
pub struct ImageBalance {
    pub limit: i64,
    pub used: i64,
    pub reserved: i64,
    pub remaining: i64,
}

pub async fn balance(db: &SqlitePool, user: i64, now: i64) -> Result<ImageBalance, sqlx::Error> {
    let (limit, used, reserved): (i64, i64, i64) = sqlx::query_as(
        "SELECT p.images, COALESCE(SUM(i.delivered),0),
         COALESCE(SUM(CASE WHEN i.delivered IS NULL AND i.expires_at > ? THEN i.requested ELSE 0 END),0)
         FROM account_credit_limits p LEFT JOIN image_credit_reservations i
         ON i.user_id=p.user_id AND i.week_start=? WHERE p.user_id=? GROUP BY p.user_id",
    )
    .bind(now)
    .bind(period_start(now))
    .bind(user)
    .fetch_one(db)
    .await?;
    Ok(ImageBalance {
        limit,
        used,
        reserved,
        remaining: (limit - used - reserved).max(0),
    })
}

pub struct ImageHold {
    db: SqlitePool,
    id: i64,
    user_id: i64,
    closed: bool,
}

fn unavailable(_: sqlx::Error) -> ToolError {
    ToolError::unavailable("Could not check the image balance. Try again later.")
}

impl ImageHold {
    pub async fn reserve(
        db: &SqlitePool,
        user: i64,
        operation: &str,
        count: u32,
    ) -> Result<Self, ToolError> {
        Self::reserve_at(db, user, operation, count, now_unix()).await
    }

    async fn reserve_at(
        db: &SqlitePool,
        user: i64,
        operation: &str,
        count: u32,
        now: i64,
    ) -> Result<Self, ToolError> {
        if !(1..=4).contains(&count) {
            return Err(ToolError::validation("Request between 1 and 4 images."));
        }
        let week = period_start(now);
        // Atomic check-and-hold includes concurrent jobs. The lease outlives the
        // tools' timeout and releases orphaned holds after a process failure.
        let id: Option<i64> = sqlx::query_scalar(
            "INSERT INTO image_credit_reservations(user_id,week_start,operation,requested,created_at,expires_at)
             SELECT user_id, ?1, ?2, ?3, ?4, ?4+600 FROM account_credit_limits p
             WHERE user_id=?5 AND ?3 + COALESCE((SELECT SUM(COALESCE(delivered,requested))
                 FROM image_credit_reservations WHERE user_id=?5 AND week_start=?1
                 AND (delivered IS NOT NULL OR expires_at>?4)),0) <= p.images RETURNING id",
        )
        .bind(week)
        .bind(operation)
        .bind(i64::from(count))
        .bind(now)
        .bind(user)
        .fetch_optional(db)
        .await
        .map_err(unavailable)?;
        let Some(id) = id else {
            let info = balance(db, user, now).await.map_err(unavailable)?;
            if info.limit == 0 {
                return Err(ToolError::unavailable(
                    "Image generation and editing are disabled for this account.",
                ));
            }
            return Err(ToolError::unavailable(format!(
                "Weekly image limit reached. {} of {} image credits available, {count} requested. \
                 Generation, edits and variations share this balance. It resets Monday at 00:00 UTC.",
                info.remaining, info.limit
            )));
        };
        Ok(Self {
            db: db.clone(),
            id,
            user_id: user,
            closed: false,
        })
    }

    pub async fn finish(mut self, count: usize) -> Result<(), ToolError> {
        let status = sqlx::query(
            "UPDATE image_credit_reservations SET delivered=?
                WHERE id=? AND user_id=? AND delivered IS NULL AND expires_at>?",
        )
        .bind(count as i64)
        .bind(self.id)
        .bind(self.user_id)
        .bind(now_unix())
        .execute(&self.db)
        .await
        .map_err(unavailable)?;
        if status.rows_affected() != 1 {
            return Err(ToolError::unavailable(
                "The image reservation expired. Please try again.",
            ));
        }
        self.closed = true;
        Ok(())
    }
}

impl Drop for ImageHold {
    fn drop(&mut self) {
        if self.closed {
            return;
        }
        // An outer timeout or cancelled request can drop the tool future.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let db = self.db.clone();
            let id = self.id;
            let user_id = self.user_id;
            runtime.spawn(async move {
                let _ = sqlx::query(
                    "UPDATE image_credit_reservations SET delivered=0
                        WHERE id=? AND user_id=? AND delivered IS NULL",
                )
                .bind(id)
                .bind(user_id)
                .execute(&db)
                .await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn fixture() -> (SqlitePool, i64) {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let user = sqlx::query_scalar(
            "INSERT INTO users (email,password_hash) VALUES ('artist@example.test','x') RETURNING id",
        ).fetch_one(&db).await.unwrap();
        (db, user)
    }

    async fn assert_balance(db: &SqlitePool, user: i64, now: i64, expected: (i64, i64, i64, i64)) {
        let b = balance(db, user, now).await.unwrap();
        assert_eq!((b.limit, b.used, b.reserved, b.remaining), expected);
    }

    #[tokio::test]
    async fn partial_delivery_and_failure_charge_only_returned_images_then_reset_on_monday() {
        let (db, user) = fixture().await;
        let now = now_unix();
        assert_balance(&db, user, now, (10, 0, 0, 10)).await;
        let generation = ImageHold::reserve_at(&db, user, "generate", 4, now)
            .await
            .unwrap();
        let variation = ImageHold::reserve_at(&db, user, "variation", 4, now)
            .await
            .unwrap();
        let edit = ImageHold::reserve_at(&db, user, "edit", 1, now)
            .await
            .unwrap();
        assert_balance(&db, user, now, (10, 0, 9, 1)).await;
        assert!(ImageHold::reserve_at(&db, user, "generate", 2, now)
            .await
            .is_err());
        generation.finish(2).await.unwrap();
        variation.finish(0).await.unwrap();
        edit.finish(1).await.unwrap();
        assert_balance(&db, user, now, (10, 3, 0, 7)).await;
        let reset = super::super::wallet::period_end(now);
        assert_balance(&db, user, reset - 1, (10, 3, 0, 7)).await;
        assert_balance(&db, user, reset, (10, 0, 0, 10)).await;
        let new_week = ImageHold::reserve_at(&db, user, "generate", 4, reset)
            .await
            .unwrap();
        assert_balance(&db, user, reset, (10, 0, 4, 6)).await;
        new_week.finish(0).await.unwrap();
    }

    #[tokio::test]
    async fn only_one_concurrent_request_can_claim_the_last_credit() {
        let (db, user) = fixture().await;
        let now = now_unix();
        for count in [4, 4, 1] {
            ImageHold::reserve_at(&db, user, "generate", count, now)
                .await
                .unwrap()
                .finish(count as usize)
                .await
                .unwrap();
        }
        let (a, b) = tokio::join!(
            ImageHold::reserve_at(&db, user, "edit", 1, now),
            ImageHold::reserve_at(&db, user, "variation", 1, now)
        );
        let (winner, error) = match (a, b) {
            (Ok(hold), Err(e)) | (Err(e), Ok(hold)) => (hold, e),
            _ => panic!("exactly one reservation should succeed"),
        };
        assert!(
            error.message.contains("Weekly image limit reached"),
            "{error}"
        );
        assert_balance(&db, user, now, (10, 9, 1, 0)).await;
        winner.finish(1).await.unwrap();
        assert_balance(&db, user, now, (10, 10, 0, 0)).await;
        assert!(ImageHold::reserve_at(&db, user, "generate", 1, now)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn image_allowances_are_per_account_and_independent_of_chat() {
        let (db, user) = fixture().await;
        let now = now_unix();
        let other: i64 = sqlx::query_scalar("INSERT INTO users (email,password_hash) VALUES ('other@example.test','x') RETURNING id")
            .fetch_one(&db).await.unwrap();
        let guest: i64 = sqlx::query_scalar("INSERT INTO users (email,password_hash,role) VALUES ('guest@example.test','x','guest') RETURNING id")
            .fetch_one(&db).await.unwrap();
        sqlx::query("UPDATE app_config SET value='3' WHERE key='credit_default_weekly_images'")
            .execute(&db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO credit_allowances (user_id,enabled,weekly_images) VALUES (?,0,1)")
            .bind(user)
            .execute(&db)
            .await
            .unwrap();
        let hold = ImageHold::reserve_at(&db, user, "edit", 1, now)
            .await
            .unwrap();
        hold.finish(1).await.unwrap();
        assert_balance(&db, user, now, (1, 1, 0, 0)).await;
        assert_balance(&db, other, now, (3, 0, 0, 3)).await;
        assert_balance(&db, guest, now, (0, 0, 0, 0)).await;
        assert!(ImageHold::reserve_at(&db, guest, "generate", 1, now)
            .await
            .is_err());
        sqlx::query("UPDATE app_config SET value='0' WHERE key='credit_default_weekly_images'")
            .execute(&db)
            .await
            .unwrap();
        assert_balance(&db, other, now, (0, 0, 0, 0)).await;
        assert!(ImageHold::reserve_at(&db, other, "generate", 1, now)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn cancelled_and_expired_jobs_release_holds_without_charging() {
        let (db, user) = fixture().await;
        let now = now_unix();
        let cancelled = ImageHold::reserve_at(&db, user, "generate", 4, now)
            .await
            .unwrap();
        drop(cancelled);
        // Outer tool cancellation drops the future and schedules a DB update.
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while balance(&db, user, now).await.unwrap().reserved != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("cancelled hold should release promptly");
        assert_balance(&db, user, now, (10, 0, 0, 10)).await;
        let then = now - 600;
        let expired = ImageHold::reserve_at(&db, user, "generate", 4, then)
            .await
            .unwrap();
        assert_balance(&db, user, then, (10, 0, 4, 6)).await;
        assert_balance(&db, user, now, (10, 0, 0, 10)).await;
        assert!(expired.finish(4).await.is_err());
        assert_balance(&db, user, now, (10, 0, 0, 10)).await;
    }
}
