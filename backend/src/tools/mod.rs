//! Modular, provider-independent first-party tool registry.
//!
//! Tools are registered statically (not executable arbitrary code) and only run
//! after server-side argument validation and permission checks. The model can
//! never execute an arbitrary backend function: it can only *propose* calls for
//! explicitly registered and permitted tools.

pub mod admin;
pub mod definitions;
pub mod errors;
pub mod executor;
pub mod permissions;
pub mod registry;
pub mod schemas;
pub mod support;
pub mod usage;

pub use errors::ToolError;
pub use registry::{ToolContext, ToolExecution, ToolRegistry};

pub use definitions::*;
