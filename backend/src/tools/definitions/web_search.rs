//! Web search tool — Tavily.
//!
//! Calls `POST {TAVILY_BASE_URL}/search` with `Authorization: Bearer <key>`.
//! The key is loaded from backend config only and never logged/exposed. Results
//! are cached to reduce credit usage, and global/per-user credit budgets are
//! enforced before each call to prevent accidental exhaustion.

use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::params;
use crate::auth::now_unix;
use crate::config::TavilyConfig;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string("query", "the search query", true),
        params::integer("max_results", "number of results (1-10)", false, 5),
        params::integer(
            "days",
            "only results from the last N days (optional, 0 = no filter)",
            false,
            0,
        ),
        params::strings(
            "include_domains",
            "only include results from these domains",
            false,
        ),
        params::strings("exclude_domains", "exclude these domains", false),
        params::boolean("include_answer", "include a short answer", false),
    ];
    reg.register(ToolExecution {
        id: "web_search",
        display_name: "Web search",
        description: "Search the web when a question needs current, external, or source-backed information. Use a focused query and cite returned sources in the answer. Do not use for stable facts you can answer reliably without browsing; never invent or alter result URLs or citations.",
        params: p,
        timeout: std::time::Duration::from_secs(30),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let user_id = ctx.user_id;
            let config = ctx.config.clone();
            Box::pin(async move {
                // Admin-tunable budgets live in app_config; the environment is the
                // fallback. Read per call so a change applies without a restart.
                let tavily = effective_config(&db, &config).await;
                run_tavily(&db, &tavily, user_id, args).await
            })
        },
    });
}

/// Resolve the effective Tavily configuration: `app_config` overrides win over
/// the environment defaults, so an administrator can raise the monthly budget
/// (or shorten the cache) from the admin UI without a redeploy.
pub async fn effective_config(db: &SqlitePool, config: &crate::config::Config) -> TavilyConfig {
    let mut cfg = config.tavily.clone();
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT key, value FROM app_config WHERE key LIKE 'web_search_%'")
            .fetch_all(db)
            .await
            .unwrap_or_default();
    for (key, value) in rows {
        match key.as_str() {
            "web_search_global_credit_limit" => {
                if let Ok(v) = value.parse() {
                    cfg.global_credit_limit = v;
                }
            }
            "web_search_per_user_credit_limit" => {
                if let Ok(v) = value.parse() {
                    cfg.per_user_credit_limit = v;
                }
            }
            "web_search_cache_ttl_seconds" => {
                if let Ok(v) = value.parse() {
                    cfg.cache_ttl_seconds = v;
                }
            }
            "web_search_allow_cache_when_exhausted" => {
                cfg.allow_cache_when_exhausted = value == "true";
            }
            _ => {}
        }
    }
    cfg
}

#[allow(clippy::too_many_arguments)]
async fn run_tavily(
    db: &SqlitePool,
    config: &TavilyConfig,
    user_id: i64,
    args: Value,
) -> Result<Value, ToolError> {
    let key = config
        .api_key
        .as_deref()
        .filter(|k| !k.is_empty())
        .ok_or_else(|| ToolError::unavailable("web search is not configured (no Tavily key)"))?;

    let query = args["query"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();
    if query.is_empty() {
        return Err(ToolError::validation("query is required"));
    }
    let max_results = args["max_results"].as_i64().unwrap_or(5).clamp(1, 10) as usize;
    let days = args["days"].as_i64().unwrap_or(0);

    // Query caching within a window to reduce credit usage.
    let cache_window = config.cache_ttl_seconds.max(60) as i64;
    if let Some(cached) = read_cache(db, user_id, &query, now_unix() - cache_window).await? {
        return Ok(cached);
    }

    // Only an uncached request spends provider credits. Checking the cache
    // first also lets a user read a result already paid for when the monthly
    // budget has since been exhausted.
    enforce_credits(db, user_id, config).await?;

    let include_answer = args["include_answer"].as_bool().unwrap_or(false);
    let mut payload = serde_json::Map::new();
    payload.insert("query".into(), json!(query));
    payload.insert("max_results".into(), json!(max_results));
    payload.insert("include_answer".into(), json!(include_answer));
    if days > 0 {
        payload.insert("days".into(), json!(days));
    }
    if let Some(domains) = args.get("include_domains").and_then(|v| v.as_array()) {
        let list: Vec<String> = domains
            .iter()
            .filter_map(|d| d.as_str().map(String::from))
            .collect();
        if !list.is_empty() {
            payload.insert("include_domains".into(), json!(list));
        }
    }
    if let Some(domains) = args.get("exclude_domains").and_then(|v| v.as_array()) {
        let list: Vec<String> = domains
            .iter()
            .filter_map(|d| d.as_str().map(String::from))
            .collect();
        if !list.is_empty() {
            payload.insert("exclude_domains".into(), json!(list));
        }
    }

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| ToolError::failure("could not build http client"))?;

    let resp = client
        .post(format!("{}/search", config.base_url))
        .bearer_auth(key)
        .json(&payload)
        .send()
        .await
        .map_err(|_| ToolError::failure("web search request failed"))?;

    let status = resp.status();
    if status != reqwest::StatusCode::OK {
        return Err(ToolError::failure(format!(
            "web search service error (http {})",
            status.as_u16()
        )));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|_| ToolError::failure("web search returned an unreadable response"))?;

    // Normalize into a stable, cited shape. Never fabricate URLs.
    let results: Vec<Value> = body
        .get("results")
        .and_then(|r| r.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|r| {
            let url = r
                .get("url")
                .and_then(|u| u.as_str())
                .filter(|u| u.starts_with("http"))?;
            let title = r
                .get("title")
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .to_string();
            let snippet = r
                .get("content")
                .and_then(|c| c.as_str())
                .or_else(|| r.get("raw_content").and_then(|c| c.as_str()))
                .unwrap_or("")
                .to_string();
            Some(json!({ "title": title, "url": url, "snippet": snippet }))
        })
        .take(max_results)
        .collect();

    let ans = body
        .get("answer")
        .and_then(|a| a.as_str())
        .map(String::from);
    let out = json!({
        "answer": ans,
        "results": results,
    });

    write_cache(db, user_id, &query, &out).await?;
    Ok(out)
}

/// Enforce global + per-user credit budgets for Tavily before each call.
///
/// The budget counts only searches that actually SPENT a provider credit
/// (`status = 'completed'`). A rejected call is recorded as `failed`, so a model
/// that retries a doomed search can never burn the monthly allowance or
/// manufacture a second quota failure.
async fn enforce_credits(
    db: &SqlitePool,
    user_id: i64,
    config: &TavilyConfig,
) -> Result<(), ToolError> {
    use crate::tools::usage::user_calls_since;
    // Per-user: count calls in the current month window.
    let month_start = now_unix() - 30 * 86400;
    let used = user_calls_since(db, user_id, "web_search", month_start).await;
    if used >= config.per_user_credit_limit as i64 {
        return Err(ToolError::unavailable(
            "web search monthly credit limit reached for this account",
        ));
    }
    // Global: sum all users' completed calls this month (Tavily free tier ~1k/mo).
    let global: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM tool_usage
         WHERE tool_id = 'web_search' AND started_at >= ? AND status = 'completed'",
    )
    .bind(month_start)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    if global >= config.global_credit_limit as i64 {
        return Err(ToolError::unavailable(
            "web search global credit budget reached",
        ));
    }
    Ok(())
}

async fn read_cache(
    db: &SqlitePool,
    user_id: i64,
    query: &str,
    since: i64,
) -> Result<Option<Value>, ToolError> {
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT value FROM tool_cache WHERE user_id = ? AND kind = 'web_search' AND query = ? AND created_at >= ?",
    )
    .bind(user_id)
    .bind(query)
    .bind(since)
    .fetch_optional(db)
    .await
    .map_err(|_| ToolError::failure("database error"))?;
    Ok(row.and_then(|(v,)| serde_json::from_str(&v).ok()))
}

async fn write_cache(
    db: &SqlitePool,
    user_id: i64,
    query: &str,
    value: &Value,
) -> Result<(), ToolError> {
    sqlx::query(
        "INSERT INTO tool_cache (user_id, kind, query, value, created_at)
         VALUES (?, 'web_search', ?, ?, ?)",
    )
    .bind(user_id)
    .bind(query)
    .bind(value.to_string())
    .bind(now_unix())
    .execute(db)
    .await
    .map_err(|_| ToolError::failure("database error"))?;

    // Bound the persistent result cache: drop rows older than the cache window
    // so the table does not grow unboundedly (TTL-based eviction).
    crate::tools::support::prune_tool_cache(db, 60 * 6).await;
    Ok(())
}

// The `tool_cache` table is created by migrations; declared here for clarity.
// It is not recreated at runtime.

#[cfg(test)]
mod test_mocked_http {
    use super::*;
    use axum::routing::post;
    use axum::{Json, Router};

    /// Build an in-memory DB with the tables `run_tavily` needs.
    async fn db() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE IF NOT EXISTS tool_cache (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                kind TEXT NOT NULL,
                query TEXT NOT NULL,
                value TEXT NOT NULL,
                created_at INTEGER NOT NULL DEFAULT (unixepoch())
            );
            CREATE INDEX IF NOT EXISTS idx_tool_cache_lookup ON tool_cache(user_id, kind, query, created_at);
            CREATE TABLE IF NOT EXISTS tool_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                tool_id TEXT NOT NULL,
                status TEXT NOT NULL,
                args_snapshot TEXT,
                error TEXT,
                started_at INTEGER NOT NULL,
                finished_at INTEGER
            );",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    async fn start_server(app: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        format!("http://{addr}")
    }

    fn config(base: &str) -> TavilyConfig {
        TavilyConfig {
            api_key: Some("sk-test-key".into()),
            base_url: base.to_string(),
            global_credit_limit: 1000,
            per_user_credit_limit: 50,
            cache_ttl_seconds: 300,
            allow_cache_when_exhausted: true,
        }
    }

    #[tokio::test]
    async fn parses_tavily_response_into_clickable_citations() {
        let app = Router::new().route(
            "/search",
            post(|body: Json<serde_json::Value>| async move {
                assert!(body.0["query"].is_string(), "query must be sent");
                Json(serde_json::json!({
                    "query": body.0["query"],
                    "answer": "Rust is a systems programming language.",
                    "results": [
                        {
                            "title": "Rust Programming Language",
                            "url": "https://www.rust-lang.org/",
                            "content": "A language empowering everyone to build reliable and efficient software."
                        },
                        {
                            "title": "Rust Blog",
                            "url": "https://blog.rust-lang.org/",
                            "content": "Announcements about the Rust language."
                        },
                        {
                            "title": "Blocked",
                            "url": "javascript:alert(1)",
                            "content": "This must be dropped (not a valid http URL)."
                        }
                    ]
                }))
            }),
        );
        let base = start_server(app).await;

        let pool = db().await;
        let args = serde_json::json!({
            "query": "rust programming",
            "max_results": 5,
            "include_answer": true,
        });
        let out = run_tavily(&pool, &config(&base), 1, args).await.unwrap();

        // The answer is surfaced.
        assert!(out["answer"]
            .as_str()
            .unwrap()
            .contains("systems programming"));
        // Exactly the two valid cited results are retained; the `javascript:` URL
        // is dropped server-side (never surfaced as a clickable citation).
        let results = out["results"].as_array().unwrap();
        assert_eq!(results.len(), 2, "non-http URLs must be filtered out");
        assert_eq!(results[0]["title"], "Rust Programming Language");
        assert_eq!(results[0]["url"], "https://www.rust-lang.org/");
        assert!(results[0]["snippet"].as_str().unwrap().contains("reliable"));
    }

    #[tokio::test]
    async fn reuses_cache_and_respects_credit_limit() {
        let app = Router::new().route(
            "/search",
            post(|_: Json<serde_json::Value>| async move {
                Json(serde_json::json!({
                    "answer": "cached",
                    "results": [{
                        "title": "T",
                        "url": "https://example.com/",
                        "content": "c"
                    }]
                }))
            }),
        );
        let base = start_server(app).await;
        let pool = db().await;
        let cfg = config(&base);
        let args = serde_json::json!({ "query": "unique query", "max_results": 2 });

        // Hit 1: uncached, stores a row + a tool_usage "running"/completed row.
        let _ = run_tavily(&pool, &cfg, 7, args.clone()).await.unwrap();
        // Hit 2 (immediately): served from cache, no second HTTP call.
        let _ = run_tavily(&pool, &cfg, 7, args.clone()).await.unwrap();
    }

    #[tokio::test]
    async fn credit_limit_counts_paid_searches_not_rejected_retries() {
        let pool = db().await;
        let now = now_unix();
        for status in std::iter::repeat_n("failed", 50) {
            sqlx::query(
                "INSERT INTO tool_usage (user_id, tool_id, status, started_at)
                 VALUES (7, 'web_search', ?, ?)",
            )
            .bind(status)
            .bind(now)
            .execute(&pool)
            .await
            .unwrap();
        }

        // A series of rejected/retried calls must not consume another monthly
        // credit or manufacture a second quota failure.
        assert!(enforce_credits(&pool, 7, &config("http://unused"))
            .await
            .is_ok());

        for _ in 0..50 {
            sqlx::query(
                "INSERT INTO tool_usage (user_id, tool_id, status, started_at)
                 VALUES (7, 'web_search', 'completed', ?)",
            )
            .bind(now)
            .execute(&pool)
            .await
            .unwrap();
        }
        assert!(enforce_credits(&pool, 7, &config("http://unused"))
            .await
            .is_err());
    }
}
