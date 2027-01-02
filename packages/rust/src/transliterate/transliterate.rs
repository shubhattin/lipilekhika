//! The entry points of the engine (`engine.rs`), with the custom options

use super::encoding::{Encoding, Utf8, Utf16};
use super::engine::{Config, Run};
use crate::custom_options::CustomOptions;
use crate::script_data::{Rule, get_custom_options, get_script_data, get_typing_map};
use crate::scripts::ScriptListEnum;
use alloc::string::String;
use alloc::vec::Vec;

fn transliterate<E: Encoding>(
    text: &E::Text,
    from: ScriptListEnum,
    to: ScriptListEnum,
    options: Option<&CustomOptions>,
) -> Vec<E::Unit> {
    let (from, to) = (get_script_data(from), get_script_data(to));
    let mut config = Config::<E, false>::new(from, to);
    let enabled = options.map_or(0, CustomOptions::as_bitmask);
    if enabled == 0 {
        return Run::transliterate(&config, text);
    }
    // Only the options which are for this script pair, and their rules in one list
    let mut active = 0;
    let mut custom_rules: Vec<Rule> = Vec::new();
    for (i, option) in get_custom_options().iter().enumerate() {
        if enabled & (1 << i) != 0 && option.is_for(from, to) {
            active |= 1 << i;
            custom_rules.extend(&option.rules);
        }
    }
    let options = CustomOptions::from_bitmask(active);
    config.custom_rules = &custom_rules;
    config.use_native_numerals = !options.normal_to_brahmic_keep_ascii_numerals;
    config.include_inherent_vowel = options.normal_to_brahmic_include_inherent_vowel;
    if options.normal_to_all_use_typing_chars {
        config.read_typing_chars();
    }
    if options.all_to_normal_preserve_specific_chars {
        config.preserved_chars = Some(get_typing_map(from));
    }
    if options.all_to_sinhala_use_conjunct_enabling_halant {
        config.join_with_zwj();
    }
    Run::transliterate(&config, text)
}

pub fn transliterate_text(
    text: &str,
    from: ScriptListEnum,
    to: ScriptListEnum,
    options: Option<&CustomOptions>,
) -> String {
    let units = transliterate::<Utf8>(text, from, to, options);
    // SAFETY: the engine writes whole characters.
    unsafe { String::from_utf8_unchecked(units) }
}

pub fn transliterate_utf16(
    text: &[u16],
    from: ScriptListEnum,
    to: ScriptListEnum,
    options: Option<&CustomOptions>,
) -> Vec<u16> {
    transliterate::<Utf16>(text, from, to, options)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::script_data::{ListKind, ScriptData};
    use crate::scripts::{SCRIPTS, Script};
    use core::str::FromStr;

    pub(crate) fn all_scripts() -> impl Iterator<Item = &'static ScriptData> {
        let of_name = |name| ScriptListEnum::from_str(name).unwrap();
        SCRIPTS
            .iter()
            .map(move |(name, _)| get_script_data(of_name(name)))
    }

    /// The same numbers on every run, each below the one it is called with
    pub(crate) fn random_numbers() -> impl FnMut(usize) -> usize {
        let mut seed: u64 = 0xD1B5_4A32_D192_ED03;
        move |below| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % below as u64) as usize
        }
    }

    /// Calls `check` with `texts` random texts for every script pair, of the characters, the keys
    /// of the map and the signs of the source script
    fn for_random_texts(
        texts: usize,
        mut check: impl FnMut(&str, &'static ScriptData, &'static ScriptData),
    ) {
        let mut random = random_numbers();
        for from in all_scripts() {
            let mut parts: Vec<&str> = from.map.entries.iter().map(|entry| entry.text).collect();
            parts.extend(&from.krama_texts);
            let customs = &get_typing_map(from).customs;
            parts.extend(customs.iter().map(|custom| custom.text));
            // the signs which change what is around them come up often
            parts.extend([from.halant, from.nuqta].repeat(30));
            let others = [
                " ", "\n", "~", ".", "-", "1", "0", "q", "\0", "\u{0304}", "\u{0323}", "\u{200D}",
                "\u{200C}", "\u{0951}", "\u{0952}", "é", "字", "😀", "्", "k", "A",
            ];
            parts.extend(others.repeat(4));
            for to in all_scripts().filter(|to| to.script != from.script) {
                for _ in 0..texts {
                    let len = 1 + random(12);
                    let text: String = (0..len).map(|_| parts[random(parts.len())]).collect();
                    check(&text, from, to);
                }
            }
        }
    }

    /// `text` with and without the loop of the usual characters (which any custom rule turns off,
    /// this one never applies), with the options that the loop has
    fn check_usual_loop(text: &str, from: &'static ScriptData, to: &'static ScriptData) {
        const NO_RULE: Rule = Rule::DirectReplace {
            to_replace: &[],
            replace_with: &[],
            replace_text: "",
        };
        for (use_native_numerals, include_inherent_vowel) in
            [(true, false), (false, false), (true, true)]
        {
            let run = |custom_rules| {
                let mut config = Config::<Utf8, false>::new(from, to);
                config.use_native_numerals = use_native_numerals;
                config.include_inherent_vowel = include_inherent_vowel;
                config.custom_rules = custom_rules;
                String::from_utf8(Run::transliterate(&config, text)).expect("valid UTF-8")
            };
            assert_eq!(
                run(&[]),
                run(&[NO_RULE]),
                "{:?} -> {:?} {use_native_numerals} {include_inherent_vowel} {text:?}",
                from.script,
                to.script
            );
        }
    }

    #[test]
    fn join_with_zwj_disables_usual_loop() {
        let from = get_script_data(ScriptListEnum::Normal);
        let to = get_script_data(ScriptListEnum::Sinhala);
        let mut config = Config::<Utf8, false>::new(from, to);
        config.join_with_zwj();
        // Even without custom rules, `read_usual` must not use the default halant table.
        let out = String::from_utf8(Run::transliterate(&config, "kt")).unwrap();
        assert_eq!(out, "ක්\u{200D}ත්\u{200D}");
    }

    #[test]
    fn usual_loop_gives_what_step_gives_for_random_texts() {
        for_random_texts(60, check_usual_loop);
    }

    #[test]
    fn usual_loop_gives_what_step_gives_on_test_data() {
        #[derive(serde::Deserialize)]
        struct Case {
            from: String,
            to: String,
            input: String,
        }
        let root = crate::tests::test_data_root();
        let mut files = Vec::new();
        crate::tests::list_yaml_files(&root, &mut files).unwrap();
        let mut count = 0;
        for file in files {
            let yaml = std::fs::read_to_string(&file).unwrap();
            let cases: Vec<Case> = serde_yaml_ng::from_str(&yaml).unwrap();
            for Case { from, to, input } in cases {
                let [from, to] = [from, to]
                    .map(|script| get_script_data(Script::from_str(&script).unwrap().into()));
                check_usual_loop(&input, from, to);
                count += 1;
            }
        }
        assert!(count > 5_000, "only {count} cases");
    }

    /// Also with a surrogate which is alone (it is U+FFFD) and with the custom options
    #[test]
    fn utf16_matches_utf8() {
        let mut random = random_numbers();
        for_random_texts(60, |text, from, to| {
            let mut units: Vec<u16> = text.encode_utf16().collect();
            let at = random(units.len() + 1);
            // the text cut inside a character, or a surrogate somewhere in it
            match random(12) {
                0 => units.truncate(at),
                1 => units.insert(at, 0xD801),
                2 => units.insert(at, 0xDC01),
                _ => {}
            }
            let options = match random(2) {
                0 => None,
                _ => Some(CustomOptions::from_bitmask(random(1 << 9) as u32)),
            };
            let utf8 = String::from_utf16_lossy(&units);
            let expected = transliterate_text(&utf8, from.script, to.script, options.as_ref());
            let output = transliterate_utf16(&units, from.script, to.script, options.as_ref());
            assert_eq!(
                String::from_utf16(&output).ok(),
                Some(expected),
                "{:?} -> {:?} {options:?} {units:x?}",
                from.script,
                to.script
            );
        });
    }

    /// `retract_to_vowel` (`kAUM`) is only tried for a match without a single krama and for ॐ: no
    /// other entry is past a vowel and a text that is not one
    #[test]
    fn retracted_matches_have_no_single_krama() {
        let maps_of = |data: &'static ScriptData| [&data.map, &get_typing_map(data).map];
        for map in all_scripts()
            .filter(|data| !data.is_brahmic)
            .flat_map(maps_of)
        {
            for entry in &map.entries {
                let mut has_vowel = false;
                for (end, c) in entry.text.char_indices() {
                    let part = map.index_of(&entry.text[..end + c.len_utf8()]);
                    let krama = map.entries[part.expect("every start is in the map")].krama;
                    let is_vowel = matches!(krama, &[krama] if matches!(
                        ListKind::of_krama(krama), ListKind::Svara | ListKind::Matra));
                    if has_vowel && !is_vowel && krama.first().is_some_and(|&krama| krama >= 0) {
                        assert!(!matches!(entry.krama, &[krama] if krama > 0), "{entry:?}");
                    }
                    has_vowel |= is_vowel;
                }
            }
        }
    }
}
