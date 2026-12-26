//! Chat: conversations, messages, and the streaming generator service.

pub mod context;
pub mod local_tool;
pub mod personalization;
pub mod service;
pub mod stream;
mod website;

pub use service::{ChatService, Conversation, Message};
