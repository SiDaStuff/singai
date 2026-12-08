//! Authentication / authorization middleware and extractors.

mod extract;

pub use crate::auth::service::User;
pub use extract::{
    clear_session_cookie, is_secure, session_cookie, AuthUser, OptionalUser, VerifiedUser,
    SESSION_COOKIE,
};
