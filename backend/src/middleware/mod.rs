//! Authentication / authorization middleware and extractors.

mod extract;

pub use crate::auth::service::User;
pub use extract::{
    clear_session_cookie, is_secure, session_cookie, AuthUser, OptionalUser, VerifiedUser,
    EMAIL_VERIFICATION_GRACE_SECONDS, SESSION_COOKIE,
};
