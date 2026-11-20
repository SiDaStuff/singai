//! Administrator services: user management, model management, quota management,
//! analytics, and audit logging.

pub mod analytics;
pub mod audit;
pub mod service;

pub use service::AdminService;
