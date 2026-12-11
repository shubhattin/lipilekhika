// The JSON types read by `lipilekhika-datagen` (it `include!`s this file): the script list and the
// custom option keys, from which it writes `src/scripts.rs` and `src/custom_options.rs`. The
// library itself reads `lipi_data.bin` (written by `make-script-data`) and does not compile this.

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

/// A custom option of `custom_options.json` (its rules are written to `lipi_data.bin` by
/// `make-script-data`; only the keys are used here).
#[derive(Debug, Deserialize)]
pub struct CustomOptionsJson {}

pub type CustomOptionMapJson = IndexMap<String, CustomOptionsJson>;

/// The name of a script data file (`<name>.json` must have it).
#[derive(Debug, Deserialize)]
pub struct ScriptNameJson {
    pub script_name: String,
}
