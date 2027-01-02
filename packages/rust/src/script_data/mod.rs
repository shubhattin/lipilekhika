mod char_table;
mod decode;
#[allow(clippy::module_inception)]
mod script_data;
mod script_list;
pub mod usual_chars;

use alloc::string::String;
use alloc::vec::Vec;

pub use char_table::DIRECT_KRAMA_FLAG;
pub use decode::{Rule, get_custom_options, get_script_data, get_typing_map, one_krama};
pub use script_data::{
    CustomChar, KRAMA_HALANT, KRAMA_SCHWA, Krama, ListKind, Map, NOT_USUAL, ScriptData, TEXT_UNITS,
    TypingMap,
};
pub use script_list::*;

use crate::CustomOptions;
use crate::scripts::{Script, ScriptListEnum};

/// Returns the list of all supported custom options for
/// transliterations for the provided script pair.
pub fn get_all_options(from_script: Script, to_script: Script) -> Vec<String> {
    let (from, to): (ScriptListEnum, ScriptListEnum) = (from_script.into(), to_script.into());
    // the text is returned as it is, no option has an effect (Hindi -> Sanskrit)
    if from == to {
        return Vec::new();
    }
    let (from, to) = (get_script_data(from), get_script_data(to));
    let options = CustomOptions::KEYS.iter().zip(get_custom_options());
    options
        .filter(|(_, option)| option.is_for(from, to))
        .map(|(key, _)| String::from(*key))
        .collect()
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
        let from = Script::from_str("dev").unwrap();
        let to = Script::from_str("tel").unwrap();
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
