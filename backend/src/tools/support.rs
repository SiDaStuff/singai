//! Internal support helpers (global tool state loader).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use sqlx::SqlitePool;

/// Load all global `tools.enabled` states into the cache once.
#[allow(clippy::type_complexity)]
pub async fn load_tool_states(
    db: &SqlitePool,
    loaded: &AtomicBool,
    cache: &Mutex<HashMap<String, bool>>,
) {
    if loaded.load(Ordering::SeqCst) {
        return;
    }
    let rows: Vec<(String, i64)> = match sqlx::query_as("SELECT tool_id, enabled FROM tools")
        .fetch_all(db)
        .await
    {
        Ok(r) => r,
        Err(_) => return,
    };
    let mut map = cache.lock().unwrap();
    for (id, enabled) in rows {
        map.insert(id, enabled != 0);
    }
    loaded.store(true, Ordering::SeqCst);
}

/// Reload global tool states (after an admin toggles something).
pub async fn reload_tool_states(
    db: &SqlitePool,
    loaded: &AtomicBool,
    cache: &Mutex<HashMap<String, bool>>,
) {
    // Invalidate the cache fully (including stale keys from tools removed from
    // the DB) instead of just overwriting matching entries.
    loaded.store(false, Ordering::SeqCst);
    cache.lock().unwrap().clear();
    load_tool_states(db, loaded, cache).await;
}

/// Delete `tool_cache` rows older than `ttl_seconds`, bounding the unbounded
/// growth of the HTTP-result cache (web_search, weather). Called opportunistically
/// on each cache write; SQLite does a cheap range delete via the
/// (user_id, kind, query, created_at) index. Never touches user/message data.
pub async fn prune_tool_cache(db: &SqlitePool, ttl_seconds: i64) {
    let cutoff = crate::auth::now_unix() - ttl_seconds;
    let _ = sqlx::query("DELETE FROM tool_cache WHERE created_at < ?")
        .bind(cutoff)
        .execute(db)
        .await;
}
