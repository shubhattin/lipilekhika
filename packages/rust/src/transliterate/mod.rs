mod custom_rules;
pub(crate) mod encoding;
pub(crate) mod engine;
pub(crate) mod helpers;
mod matcher;
mod tamil_ext;
#[allow(clippy::module_inception)]
pub(crate) mod transliterate;

pub use transliterate::{transliterate_text, transliterate_utf16};
