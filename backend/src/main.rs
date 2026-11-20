//! Sing AI backend — Axum HTTP API.
//!
//! Reads configuration and runs the server. The heavy lifting lives in
//! [`sing_ai_backend`] (the library crate) so the CLI can share the modules.

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    sing_ai_backend::run().await?;
    Ok(())
}
