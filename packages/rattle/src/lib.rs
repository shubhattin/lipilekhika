//! Lipi Lekhika — transliteration for Indian Brahmic scripts.
//!
//! Converts text between scripts and languages (Roman, Devanagari, Bengali, Tamil,
//! and others) using embedded script data. Exposes transliteration, per-script
//! typing emulation, and custom transliteration options.
//!
//! A port of the Rust package (`packages/rust`) to [Rattle](https://github.com/anthropics/rattle).

use crate::script_data::ScriptData;
pub use crate::script_data::{ScriptListData, get_all_options, get_script_list_data};
pub use crate::typing::{
    KramaDataItem, ListType, ScriptTypingDataMap, TypingDataMapItem, get_script_input_texts,
    get_script_krama_data, get_script_typing_data_map,
};
use alloc::borrow::Cow;
pub use custom_options::{CustomOptions, CustomOptionsBuilder, UnknownCustomOptionKey};
pub use scripts::{Script, ScriptListEnum};
mod script_data;
mod transliterate;

pub mod custom_options;
pub mod scripts;
pub mod typing;

/// Transliterates `text` from `from` to `to`.
///
/// - `from` / `to` can be script or language names/aliases
/// - `trans_options` are the custom transliteration options
///
pub fn transliterate<'a>(
    text: &'a (impl AsRef<str> + ?Sized),
    from: Script,
    to: Script,
    trans_options: Option<&CustomOptions>,
) -> Cow<'a, str> {
    let text = text.as_ref();
    let (from, to): (ScriptListEnum, ScriptListEnum) = (from.into(), to.into());
    if from == to {
        return Cow::Borrowed(text);
    }
    Cow::Owned(transliterate::transliterate_text(
        text,
        from,
        to,
        trans_options,
    ))
}

/// [`transliterate`] of a UTF-16 text, for languages whose strings are UTF-16 (JavaScript, Java):
/// it is read and written directly, not converted to UTF-8 and back.
///
/// A surrogate without its other half is read as U+FFFD, like in every conversion to UTF-8.
pub fn transliterate_utf16<'a>(
    text: &'a [u16],
    from: Script,
    to: Script,
    trans_options: Option<&CustomOptions>,
) -> Cow<'a, [u16]> {
    let (from, to): (ScriptListEnum, ScriptListEnum) = (from.into(), to.into());
    if from == to {
        return Cow::Borrowed(text);
    }
    Cow::Owned(transliterate::transliterate_utf16(
        text,
        from,
        to,
        trans_options,
    ))
}

/// Returns the schwa deletion characteristic of the script provided.
pub fn get_schwa_status_for_script(script: Script) -> Option<bool> {
    let script_data = preload_script_data(script);
    script_data.is_brahmic.then_some(script_data.schwa_property)
}

/// Preload script data for a script or language.
pub fn preload_script_data(script: Script) -> &'static ScriptData {
    script_data::get_script_data(script.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::string::ToString;
    use core::str::FromStr;

    fn contains_vedic_svara(s: &str) -> bool {
        const VEDIC_SVARAS: [&str; 4] = ["॒", "॑", "᳚", "᳛"];
        VEDIC_SVARAS.iter().any(|sv| s.contains(*sv))
    }

    #[test]
    fn transliteration_yaml_test_data() {
        let (mut checks, mut skipped, mut failures) = (0, 0, 0);
        for case in test_data::transliteration() {
            if case.todo {
                skipped += 1;
                continue;
            }
            let from = Script::from_str(&case.from).unwrap();
            let to = Script::from_str(&case.to).unwrap();
            let options = (!case.options.is_empty())
                .then(|| CustomOptions::try_from_pairs(case.options.clone()).unwrap());
            let mut check = |kind: &str, input: &str, output: &str, expected: &str| {
                checks += 1;
                if output != expected {
                    failures += 1;
                    println!("{} {} {kind}: {input:?}", case.file, case.index);
                    println!("  expected {expected:?}\n  got      {output:?}");
                }
            };
            let result = transliterate(&case.input, from, to, options.as_ref());
            let is_auto = case.file.contains("/auto");
            if is_auto && case.to == "Tamil-Extended" && contains_vedic_svara(&result) {
                skipped += 1;
                continue;
            }
            check("forward", &case.input, &result, &case.output);
            if case.reversible {
                let reversed = transliterate(&result, to, from, options.as_ref());
                check("reverse", &result, &reversed, &case.input);
            }
        }
        // (the numbers of the Rust package's test)
        assert_eq!((checks, skipped, failures), (18084, 84, 0));
    }

    /// `UnknownCustomOptionKey` is an error type: it works with `?` into `Box<dyn Error>` (#185)
    #[test]
    fn unknown_custom_option_key_is_an_error() {
        let err = CustomOptions::default().try_set("nope", true).unwrap_err();
        let boxed: alloc::boxed::Box<dyn core::error::Error> = alloc::boxed::Box::new(err);
        assert_eq!(
            boxed.to_string(),
            "unknown custom transliteration option key"
        );
        fn parse() -> Result<CustomOptions, alloc::boxed::Box<dyn core::error::Error>> {
            Ok(CustomOptions::try_from_pairs([("nope", true)])?)
        }
        assert!(parse().is_err());
    }
}
