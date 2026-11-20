//! Conversation search tool — full-text search over the authenticated user's
//! own conversations only.

use serde_json::{json, Value};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string(
            "query",
            "keywords to search for in the user's conversations",
            true,
        ),
        params::integer("limit", "max results", false, 8),
    ];
    reg.register(ToolExecution {
        id: "conversation_search",
        display_name: "Search conversations",
        description: "Full-text search of the user's own conversations with excerpts and titles.",
        params: p,
        timeout: std::time::Duration::from_secs(10),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let user_id = ctx.user_id;
            Box::pin(async move {
                let q = args["query"].as_str().unwrap_or_default().trim();
                if q.is_empty() {
                    return Err(ToolError::validation("query is required"));
                }
                let limit = args["limit"].as_i64().unwrap_or(8).min(25);
                // User-scoped: join messages → conversations owned by this user.
                // Prefer FTS if rows exist, else a LIKE scan (correct, simple).
                let rows: Vec<(i64, String, String)> = sqlx::query_as(
                    "SELECT c.id, c.title, m.content
                     FROM messages m
                     JOIN conversations c ON c.id = m.conversation_id AND c.user_id = ?
                     WHERE m.content LIKE ?
                     ORDER BY m.created_at DESC
                     LIMIT ?",
                )
                .bind(user_id)
                .bind(format!("%{q}%"))
                .bind(limit)
                .fetch_all(&db)
                .await
                .map_err(|_| ToolError::failure("database error"))?;

                let results: Vec<Value> = rows
                    .into_iter()
                    .map(|(conv_id, title, content)| {
                        let excerpt: String = excerpt(&content, q);
                        json!({
                            "conversation_id": conv_id,
                            "title": title,
                            "excerpt": excerpt,
                        })
                    })
                    .collect();
                Ok(json!({ "results": results, "count": results.len() }))
            })
        },
    });
}

fn excerpt(content: &str, q: &str) -> String {
    let idx = content.to_lowercase().find(&q.to_lowercase()).unwrap_or(0);
    let start = idx.saturating_sub(60);
    let end = (idx + q.len() + 120).min(content.len());
    let mut s = content[start..end].to_string();
    if start > 0 {
        s = format!("…{s}");
    }
    if end < content.len() {
        s.push('…');
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpt_midpoints() {
        let content = "The quick brown fox jumps over the lazy dog, repeatedly.";
        let e = excerpt(content, "fox");
        assert!(e.contains("fox"));
        assert!(e.chars().count() <= 140);
    }
}
