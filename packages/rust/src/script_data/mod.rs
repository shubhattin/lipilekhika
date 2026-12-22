mod char_table;
// Where the script data comes from: `lipi_data.bin`, read in place, or with the `compact-data`
// feature the compact text, decoded on first use. Both have the same items.
mod custom_options;
mod schema;
#[allow(clippy::module_inception)]
mod script_data;
mod script_list;
#[cfg_attr(not(feature = "compact-data"), path = "blob.rs")]
#[cfg_attr(feature = "compact-data", path = "compact.rs")]
mod store;
pub mod usual_chars;

use alloc::string::String;
use alloc::vec::Vec;

pub use char_table::{CharIndexTable, DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG};
pub use custom_options::*;
pub use schema::*;
pub use script_data::ScriptData;
pub use script_list::*;
pub use store::{Rule, ToReplace};

use crate::scripts::Script;

/// Returns the list of all supported custom options for
/// transliterations for the provided script pair.
pub fn get_all_options(from_script: Script, to_script: Script) -> Vec<String> {
    let from_script: crate::scripts::ScriptListEnum = from_script.into();
    let to_script: crate::scripts::ScriptListEnum = to_script.into();
    // the text is returned as it is, no option has an effect (Hindi -> Sanskrit)
    if from_script == to_script {
        return Vec::new();
    }
    let from_script_data = ScriptData::get_script_data(&from_script);
    let to_script_data = ScriptData::get_script_data(&to_script);
    let all_options_enabled = crate::CustomOptions::all_enabled();

    let active_options = crate::transliterate::transliterate::get_active_custom_options(
        from_script_data,
        to_script_data,
        Some(&all_options_enabled),
    );

    // Preserve `custom_options.json` order by filtering in that key order.
    let mut ordered: Vec<String> = Vec::new();
    for key in crate::CustomOptions::KEYS {
        if active_options.get(key).unwrap_or(false) {
            ordered.push(String::from(*key));
        }
    }

    ordered
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scripts::Script;
    use std::str::FromStr;

    #[test]
    fn test_get_all_option_valid_scripts() {
        let _ = get_all_options(Script::Devanagari, Script::Telugu);
    }

    #[test]
    fn test_get_all_option_normalized_names() {
        let from = Script::from_str("dev").unwrap().into();
        let to = Script::from_str("tel").unwrap().into();
        let _ = get_all_options(from, to);
    }

    #[test]
    fn same_script_pair_has_no_options() {
        // Hindi and Sanskrit are both Devanagari, the text is returned as it is
        let hindi = Script::from_str("Hindi").unwrap();
        let sanskrit = Script::from_str("Sanskrit").unwrap();
        assert!(get_all_options(hindi, sanskrit).is_empty());
        assert!(get_all_options(Script::Devanagari, Script::Devanagari).is_empty());
    }
}
