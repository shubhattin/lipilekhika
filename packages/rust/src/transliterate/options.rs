use crate::custom_options::CustomOptions;
use crate::script_data::{CustomOptionScriptTypeEnum, Rule, ScriptData};
use alloc::vec::Vec;

/// maps the ScriptData type to Custom Option Script Type
fn custom_option_script_type_of(
    script_data: &ScriptData,
) -> crate::script_data::CustomOptionScriptTypeEnum {
    if script_data.is_brahmic() {
        crate::script_data::CustomOptionScriptTypeEnum::Brahmic
    } else {
        crate::script_data::CustomOptionScriptTypeEnum::Other
    }
}
/// also consider the all case for matching
fn custom_option_script_type_matches(
    expected: CustomOptionScriptTypeEnum,
    actual: CustomOptionScriptTypeEnum,
) -> bool {
    matches!(expected, CustomOptionScriptTypeEnum::All) || expected == actual
}
pub fn get_active_custom_options(
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    input_options: Option<&CustomOptions>,
) -> CustomOptions {
    let Some(input_options) = input_options else {
        return CustomOptions::default();
    };

    let from_script_name = from_script_data.script_name;
    let to_script_name = to_script_data.script_name;
    let input_mask = input_options.as_bitmask();
    if input_mask == 0 {
        return CustomOptions::default();
    }
    let mut active_mask = 0u32;

    let from_type = custom_option_script_type_of(from_script_data);
    let to_type = custom_option_script_type_of(to_script_data);
    let all_options = crate::script_data::get_custom_options();

    for (i, option_info) in all_options.iter().enumerate() {
        let bit = 1u32 << i;
        if (input_mask & bit) == 0 {
            continue;
        }

        let from_matches = option_info
            .from_script_type
            .is_some_and(|t| custom_option_script_type_matches(t, from_type))
            || option_info
                .from_script_name
                .as_ref()
                .is_some_and(|names| names.iter().any(|n| n == from_script_name));
        if !from_matches {
            continue;
        }

        let to_matches = option_info
            .to_script_type
            .is_some_and(|t| custom_option_script_type_matches(t, to_type))
            || option_info
                .to_script_name
                .as_ref()
                .is_some_and(|names| names.iter().any(|n| n == to_script_name));

        if to_matches {
            active_mask |= bit;
        }
    }

    CustomOptions::from_bitmask(active_mask)
}

#[derive(Debug, Clone)]
pub struct ResolvedTransliterationRules {
    pub trans_options: CustomOptions,
    pub custom_rules: Vec<Rule>,
}
/// Resolves active options once and flattens enabled rules into a single list.
pub fn resolve_transliteration_rules(
    from_script_data: &ScriptData,
    to_script_data: &ScriptData,
    transliteration_input_options: Option<&CustomOptions>,
) -> ResolvedTransliterationRules {
    // The overwhelmingly common API call has no custom options. Avoid loading
    // and scanning custom-option data when every option is necessarily disabled.
    if transliteration_input_options.is_none() {
        return ResolvedTransliterationRules {
            trans_options: CustomOptions::default(),
            custom_rules: Vec::new(),
        };
    }

    let trans_options = get_active_custom_options(
        from_script_data,
        to_script_data,
        transliteration_input_options,
    );

    let mut custom_rules: Vec<Rule> = Vec::new();
    let active_mask = trans_options.as_bitmask();
    if active_mask != 0 {
        for (i, opt) in crate::script_data::get_custom_options().iter().enumerate() {
            if (active_mask & (1u32 << i)) != 0 {
                custom_rules.extend(opt.rules());
            }
        }
    }

    ResolvedTransliterationRules {
        trans_options,
        custom_rules,
    }
}
