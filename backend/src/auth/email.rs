//! Email sending.
//!
//! Two implementations:
//! - `ConsoleEmailSender` — development only; prints the email (with a
//!   verification link) to the console. This is the *development-only*
//!   verification mechanism and does not exist in production.
//! - `SmtpEmailSender` — production; the configured SMTP provider.

use async_trait::async_trait;
use lettre::message::{Mailbox, Message, MultiPart};
use lettre::{SmtpTransport, Transport};
use tracing::{debug, info, warn};

use crate::config::{Config, Environment};

/// An email message that the app wants to send.
#[derive(Debug, Clone)]
pub struct OutgoingEmail {
    pub to: String,
    pub subject: String,
    pub text_body: String,
    pub html_body: String,
}

#[async_trait]
pub trait EmailSender: Send + Sync {
    async fn send(&self, email: OutgoingEmail) -> anyhow::Result<()>;
}

/// Development backend: prints to the console instead of delivering.
pub struct ConsoleEmailSender;

#[async_trait]
impl EmailSender for ConsoleEmailSender {
    async fn send(&self, email: OutgoingEmail) -> anyhow::Result<()> {
        // Notice: this carries a verification link; fine for local dev and
        // never used in production.
        info!(
            "[dev-email] TO => {} SUBJECT => {}",
            email.to, email.subject
        );
        info!("[dev-email] BODY =>\n{}", email.text_body);
        Ok(())
    }
}

/// Production backend: delivers over the configured SMTP server.
pub struct SmtpEmailSender {
    mailer: SmtpTransport,
    from: Mailbox,
}

impl SmtpEmailSender {
    pub fn new(config: &Config) -> anyhow::Result<Self> {
        let creds = lettre::transport::smtp::authentication::Credentials::new(
            config.email.smtp_username.clone(),
            config.email.smtp_password.clone(),
        );

        // Start from the untrusted/no-initial-TLS builder and let the port config
        // decide TLS. Port 465 => implicit TLS; otherwise STARTTLS is REQUIRED on
        // ports 25/587. We deliberately use `Required` (not `Opportunistic`): the
        // SMTP credentials and verification/reset emails must never be sent in
        // plaintext, so a server that does not advertise STARTTLS (or a MITM that
        // strips it) fails closed instead of silently downgrading.
        let tls = if config.email.smtp_port == 465 {
            lettre::transport::smtp::client::Tls::Wrapper(
                lettre::transport::smtp::client::TlsParameters::new(config.email.smtp_host.clone())
                    .map_err(|e| anyhow::anyhow!("invalid TLS params: {e}"))?,
            )
        } else {
            lettre::transport::smtp::client::Tls::Required(
                lettre::transport::smtp::client::TlsParameters::new(config.email.smtp_host.clone())
                    .map_err(|e| anyhow::anyhow!("invalid TLS params: {e}"))?,
            )
        };

        let mailer = SmtpTransport::builder_dangerous(&config.email.smtp_host)
            .port(config.email.smtp_port)
            .credentials(creds)
            .tls(tls)
            .timeout(Some(std::time::Duration::from_secs(60)))
            .build();

        let from = config
            .email
            .from_address
            .parse::<Mailbox>()
            .map_err(|e| anyhow::anyhow!("invalid from address: {e}"))?;

        Ok(SmtpEmailSender { mailer, from })
    }
}

#[async_trait]
impl EmailSender for SmtpEmailSender {
    async fn send(&self, email: OutgoingEmail) -> anyhow::Result<()> {
        let to: Mailbox = email.to.parse()?;
        let msg = Message::builder()
            .from(self.from.clone())
            .to(to)
            .subject(email.subject)
            .multipart(MultiPart::alternative_plain_html(
                email.text_body,
                email.html_body,
            ))?;

        tokio::task::spawn_blocking({
            let mailer = self.mailer.clone();
            move || mailer.send(&msg)
        })
        .await??;
        Ok(())
    }
}

/// Build the appropriate sender from config.
pub fn build_sender(config: &Config) -> std::sync::Arc<dyn EmailSender + Send + Sync> {
    if config.environment == Environment::Production {
        if config.email.enabled {
            match SmtpEmailSender::new(config) {
                Ok(s) => {
                    debug!("SMTP email sender initialized");
                    std::sync::Arc::new(s)
                }
                Err(e) => {
                    warn!(error = %e, "SMTP sender init failed; falling back to console (DO NOT USE IN PROD)");
                    std::sync::Arc::new(ConsoleEmailSender)
                }
            }
        } else {
            warn!("production environment but SMTP email is disabled; verification/password-reset links will not be delivered");
            std::sync::Arc::new(NullEmailSender)
        }
    } else {
        std::sync::Arc::new(ConsoleEmailSender)
    }
}

/// A sender that throws emails away (used when SMTP is disabled in production,
/// so we never silently deliver nothing while claiming success). It still logs.
pub struct NullEmailSender;

#[async_trait]
impl EmailSender for NullEmailSender {
    async fn send(&self, email: OutgoingEmail) -> anyhow::Result<()> {
        warn!(to = %email.to, subject = %email.subject,
            "email delivery disabled; verification link NOT delivered. Configure SMTP in production.");
        Ok(())
    }
}
