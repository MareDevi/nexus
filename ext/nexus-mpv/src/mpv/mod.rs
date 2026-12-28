//! Modular `libmpv` client layer: raw C FFI, configuration/quality baseline,
//! and bundled GLSL shader management.

pub mod config;
pub mod ffi;
pub mod rife;
pub mod shaders;

pub use config::*;
pub use ffi::*;
pub use rife::*;
pub use shaders::*;
