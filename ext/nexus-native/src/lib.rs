//! Nexus native Rust extension (`nexus-native` nshm).

mod blocking;
mod cache;
mod config;
mod db;
mod device;
mod diagnostics;
mod discovery;
mod oauth;
mod secret;
mod storage;

use nsh_core::prelude::*;

pub use cache::CacheStore;
pub use config::ConfigStore;
pub use db::StateStore;
pub use device::DeviceInfo;
pub use diagnostics::Diagnostics;
pub use discovery::LanDiscovery;
pub use oauth::OAuthCallback;
pub use secret::SecretStore;

#[native_module("nexus-native")]
fn native(registry: &mut Registry) {
    registry
        .module::<Diagnostics>()
        .module::<DeviceInfo>()
        .module::<ConfigStore>()
        .module::<StateStore>()
        .module::<CacheStore>()
        .module::<SecretStore>()
        .module::<LanDiscovery>()
        .module::<OAuthCallback>();
}
