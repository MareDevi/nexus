//! Nexus native Rust extension (`nexus-native` nshm).

mod ai_packs;
mod blocking;
mod cache;
mod config;
mod cover_palette;
mod danmaku_client;
mod db;
mod device;
mod diagnostics;
mod discovery;
mod fonts;
mod inhibit;
mod media_session;
mod oauth;
mod secret;
mod storage;
mod stream_transport;

use nsh_core::prelude::*;

pub use ai_packs::AiPackManager;
pub use cache::CacheStore;
pub use config::ConfigStore;
pub use danmaku_client::DanmakuClient;
pub use db::StateStore;
pub use device::DeviceInfo;
pub use diagnostics::Diagnostics;
pub use discovery::LanDiscovery;
pub use fonts::SystemFonts;
pub use inhibit::PowerInhibit;
pub use media_session::SystemMedia;
pub use oauth::OAuthCallback;
pub use secret::SecretStore;
pub use stream_transport::StreamTransport;

#[native_module("nexus-native")]
fn native(registry: &mut Registry) {
    registry
        .module::<AiPackManager>()
        .module::<Diagnostics>()
        .module::<DeviceInfo>()
        .module::<ConfigStore>()
        .module::<StateStore>()
        .module::<CacheStore>()
        .module::<cover_palette::CoverPalette>()
        .module::<SecretStore>()
        .module::<LanDiscovery>()
        .module::<SystemFonts>()
        .module::<OAuthCallback>()
        .module::<SystemMedia>()
        .module::<PowerInhibit>()
        .module::<StreamTransport>()
        .module::<DanmakuClient>();
}
