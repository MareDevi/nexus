use nsh_core::prelude::*;

/// Local diagnostics. All file operations run on the diagnostics thread.
#[module]
pub struct Diagnostics;

#[module]
impl Diagnostics {
    /// Enqueue an allowlisted event without waiting for storage.
    pub fn record(event: String) -> bool {
        nexus_diagnostics::record_json(&event)
    }

    /// Enable detailed events for up to fifteen minutes.
    pub fn set_verbose(enabled: bool) -> bool {
        nexus_diagnostics::verbose(enabled);
        true
    }

    /// Query local diagnostic history or prepare a report.
    pub async fn query(filter: String) -> String {
        nexus_diagnostics::query(filter).await
    }

    /// Read a bounded, filtered preview of the host log.
    pub async fn runtime_tail() -> String {
        nexus_diagnostics::set_path(nsh_core::element::log_file());
        nexus_diagnostics::query(r#"{"runtime":true}"#.into()).await
    }
}
