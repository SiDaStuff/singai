//! Conversation and message persistence (CRUD + ownership enforcement).
//!
//! Every query scopes by `user_id`, so a user can only ever read or mutate
//! their own conversations and messages. This is the ownership boundary that
//! the tests target.

use sqlx::SqlitePool;

use crate::auth::now_unix;
use crate::errors::ApiError;

#[derive(Debug, Clone)]
pub struct Conversation {
    pub id: i64,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct Message {
    pub id: i64,
    pub conversation_id: i64,
    pub role: String,
    pub content: String,
    pub model_id: Option<i64>,
    pub provider: Option<String>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub created_at: i64,
}

pub struct ChatService {
    db: SqlitePool,
}

impl ChatService {
    pub fn new(db: SqlitePool) -> Self {
        ChatService { db }
    }

    // -----------------------------------------------------------------
    // Conversations
    // -----------------------------------------------------------------
    pub async fn list_conversations(&self, user_id: i64) -> Result<Vec<Conversation>, ApiError> {
        let rows = sqlx::query_as::<_, (i64, String, i64, i64)>(
            "SELECT id, title, created_at, updated_at FROM conversations
             WHERE user_id = ? ORDER BY updated_at DESC",
        )
        .bind(user_id)
        .fetch_all(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;

        Ok(rows
            .into_iter()
            .map(|(id, title, created_at, updated_at)| Conversation {
                id,
                title,
                created_at,
                updated_at,
            })
            .collect())
    }

    /// Create a conversation. Returns the new id.
    pub async fn create_conversation(&self, user_id: i64) -> Result<Conversation, ApiError> {
        let now = now_unix();
        let row = sqlx::query(
            "INSERT INTO conversations (user_id, title, created_at, updated_at) VALUES (?, 'New conversation', ?, ?)",
        )
        .bind(user_id)
        .bind(now)
        .bind(now)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;

        let id = row.last_insert_rowid();
        Ok(Conversation {
            id,
            title: "New conversation".into(),
            created_at: now,
            updated_at: now,
        })
    }

    async fn conversation_owned(&self, user_id: i64, conv_id: i64) -> Result<bool, ApiError> {
        let cnt: Option<i64> =
            sqlx::query_scalar("SELECT id FROM conversations WHERE id = ? AND user_id = ?")
                .bind(conv_id)
                .bind(user_id)
                .fetch_optional(&self.db)
                .await
                .map_err(|_| ApiError::internal())?;
        Ok(cnt.is_some())
    }

    pub async fn rename_conversation(
        &self,
        user_id: i64,
        conv_id: i64,
        title: &str,
    ) -> Result<(), ApiError> {
        let title = title.trim();
        if title.is_empty() {
            return Err(ApiError::bad_request("title cannot be empty"));
        }
        if !self.conversation_owned(user_id, conv_id).await? {
            return Err(ApiError::not_found("conversation"));
        }
        sqlx::query(
            "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        )
        .bind(title)
        .bind(now_unix())
        .bind(conv_id)
        .bind(user_id)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;
        Ok(())
    }

    pub async fn delete_conversation(&self, user_id: i64, conv_id: i64) -> Result<(), ApiError> {
        let res = sqlx::query("DELETE FROM conversations WHERE id = ? AND user_id = ?")
            .bind(conv_id)
            .bind(user_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        if res.rows_affected() == 0 {
            return Err(ApiError::not_found("conversation"));
        }
        Ok(())
    }

    pub async fn get_conversation(
        &self,
        user_id: i64,
        conv_id: i64,
    ) -> Result<Conversation, ApiError> {
        let row = sqlx::query_as::<_, (i64, String, i64, i64)>(
            "SELECT id, title, created_at, updated_at FROM conversations WHERE id = ? AND user_id = ?",
        )
        .bind(conv_id)
        .bind(user_id)
        .fetch_optional(&self.db)
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::not_found("conversation"))?;
        Ok(Conversation {
            id: row.0,
            title: row.1,
            created_at: row.2,
            updated_at: row.3,
        })
    }

    // -----------------------------------------------------------------
    // Messages
    // -----------------------------------------------------------------
    pub async fn list_messages(
        &self,
        user_id: i64,
        conv_id: i64,
    ) -> Result<Vec<Message>, ApiError> {
        if !self.conversation_owned(user_id, conv_id).await? {
            return Err(ApiError::not_found("conversation"));
        }
        let rows = sqlx::query_as::<_, (i64, i64, String, String, Option<i64>, Option<String>, Option<i64>, Option<i64>, i64)>(
            "SELECT id, conversation_id, role, content, model_id, provider, input_tokens, output_tokens, created_at
             FROM messages WHERE conversation_id = ? ORDER BY created_at, id",
        )
        .bind(conv_id)
        .fetch_all(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;

        Ok(rows
            .into_iter()
            .map(
                |(
                    id,
                    conversation_id,
                    role,
                    content,
                    model_id,
                    provider,
                    input_tokens,
                    output_tokens,
                    created_at,
                )| Message {
                    id,
                    conversation_id,
                    role,
                    content,
                    model_id,
                    provider,
                    input_tokens,
                    output_tokens,
                    created_at,
                },
            )
            .collect())
    }

    /// Append a message to a conversation (ownership-checked).
    #[allow(clippy::too_many_arguments)]
    pub async fn add_message(
        &self,
        user_id: i64,
        conv_id: i64,
        role: &str,
        content: &str,
        model_id: Option<i64>,
        provider: Option<&str>,
        input_tokens: Option<i64>,
        output_tokens: Option<i64>,
    ) -> Result<Message, ApiError> {
        if !self.conversation_owned(user_id, conv_id).await? {
            return Err(ApiError::not_found("conversation"));
        }
        let now = now_unix();
        let res = sqlx::query(
            "INSERT INTO messages (conversation_id, role, content, model_id, provider, input_tokens, output_tokens, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(conv_id)
        .bind(role)
        .bind(content)
        .bind(model_id)
        .bind(provider)
        .bind(input_tokens)
        .bind(output_tokens)
        .bind(now)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;

        // Touch the conversation's updated_at so it sorts to the top.
        sqlx::query("UPDATE conversations SET updated_at = ? WHERE id = ? AND user_id = ?")
            .bind(now)
            .bind(conv_id)
            .bind(user_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        Ok(Message {
            id: res.last_insert_rowid(),
            conversation_id: conv_id,
            role: role.to_string(),
            content: content.to_string(),
            model_id,
            provider: provider.map(String::from),
            input_tokens,
            output_tokens,
            created_at: now,
        })
    }

    /// List messages for building a provider prompt. Ownership is assumed to have
    /// been established by the caller (the user message was already persisted).
    pub async fn list_messages_for_prompt(&self, conv_id: i64) -> Result<Vec<Message>, ApiError> {
        let rows = sqlx::query_as::<_, (String, String)>(
            // role, content
            "SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY created_at, id",
        )
        .bind(conv_id)
        .fetch_all(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;

        Ok(rows
            .into_iter()
            .map(|(role, content)| Message {
                id: 0,
                conversation_id: conv_id,
                role,
                content,
                model_id: None,
                provider: None,
                input_tokens: None,
                output_tokens: None,
                created_at: 0,
            })
            .collect())
    }

    /// Update the content/tokens of an assistant message (ownership-checked).
    pub async fn update_message_content(
        &self,
        user_id: i64,
        conv_id: i64,
        message_id: i64,
        content: &str,
        input_tokens: Option<i64>,
        output_tokens: Option<i64>,
    ) -> Result<(), ApiError> {
        if !self.conversation_owned(user_id, conv_id).await? {
            return Err(ApiError::not_found("conversation"));
        }
        let updated = sqlx::query(
            "UPDATE messages SET content = ?, input_tokens = ?, output_tokens = ? WHERE id = ? AND conversation_id = ? AND role = 'assistant'",
        )
        .bind(content)
        .bind(input_tokens)
        .bind(output_tokens)
        .bind(message_id)
        .bind(conv_id)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;
        if updated.rows_affected() == 0 {
            return Err(ApiError::not_found("assistant message"));
        }
        Ok(())
    }

    /// Let the conversation owner edit one of their own user-role messages.
    /// Assistant/system messages cannot be edited.
    pub async fn edit_message(
        &self,
        user_id: i64,
        conv_id: i64,
        message_id: i64,
        content: &str,
    ) -> Result<(), ApiError> {
        if !self.conversation_owned(user_id, conv_id).await? {
            return Err(ApiError::not_found("conversation"));
        }
        let updated = sqlx::query(
            "UPDATE messages SET content = ? WHERE id = ? AND conversation_id = ? AND role = 'user'",
        )
        .bind(content.trim())
        .bind(message_id)
        .bind(conv_id)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;
        if updated.rows_affected() == 0 {
            return Err(ApiError::not_found(
                "message (only your own user messages can be edited)",
            ));
        }
        Ok(())
    }
}
