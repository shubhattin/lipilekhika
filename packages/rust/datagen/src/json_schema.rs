//! The JSON types read here: the script list and the custom option keys, from which
//! `src/scripts.rs` and `src/custom_options.rs` are written. The library itself reads
//! `script_data.txt` (written by `make-script-data`).

use foldhash::fast::RandomState as IndexMapHasher;
use indexmap::IndexMap as IndexMapImpl;
use serde::Deserialize;

type IndexMap<K, V> = IndexMapImpl<K, V, IndexMapHasher>;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptListDataJson {
    // IndexMap used to preserve order of keys
    pub scripts: IndexMap<String, u8>,
    pub langs: IndexMap<String, u8>,
    /// all langs are mapped to a script
    pub lang_script_map: IndexMap<String, String>,
    /// contains aliases which map to script
    pub script_alternates_map: IndexMap<String, String>,
}

/// A custom option of `custom_options.json` (its rules are written to `script_data.txt` by
/// `make-script-data`; only the keys are used here).
#[derive(Debug, Deserialize)]
pub struct CustomOptionsJson {}

pub type CustomOptionMapJson = IndexMap<String, CustomOptionsJson>;

/// The name of a script data file (`<name>.json` must have it).
#[derive(Debug, Deserialize)]
pub struct ScriptNameJson {
    pub script_name: String,
}
