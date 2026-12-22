use crate::custom_options::CustomOptions;
use crate::script_data::{
    CustomOptionScriptTypeEnum, Rule, ScriptData, TextList, get_custom_options,
};
use alloc::vec::Vec;

/// Whether an option is for a script: of the type (`All`: every one) or one of the names
fn is_for_script(
    script_data: &ScriptData,
    script_type: Option<CustomOptionScriptTypeEnum>,
    names: Option<&TextList>,
) -> bool {
    let is_type = match script_type {
        Some(CustomOptionScriptTypeEnum::All) => true,
        Some(CustomOptionScriptTypeEnum::Brahmic) => script_data.is_brahmic(),
        Some(CustomOptionScriptTypeEnum::Other) => !script_data.is_brahmic(),
        None => false,
    };
    is_type || names.is_some_and(|names| names.iter().any(|n| n == script_data.script_name))
}

pub fn get_active_custom_options(
    from: &ScriptData,
    to: &ScriptData,
    input_options: Option<&CustomOptions>,
) -> CustomOptions {
    let input_mask = input_options.map_or(0, CustomOptions::as_bitmask);
    if input_mask == 0 {
        return CustomOptions::default();
    }
    let mut active_mask = 0u32;
    for (i, option) in get_custom_options().iter().enumerate() {
        if input_mask & (1 << i) != 0
            && is_for_script(
                from,
                option.from_script_type,
                option.from_script_name.as_ref(),
            )
            && is_for_script(to, option.to_script_type, option.to_script_name.as_ref())
        {
            active_mask |= 1 << i;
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
    from: &ScriptData,
    to: &ScriptData,
    input_options: Option<&CustomOptions>,
) -> ResolvedTransliterationRules {
    // (without options the ones of the scripts are not even read)
    let trans_options = get_active_custom_options(from, to, input_options);
    let active_mask = trans_options.as_bitmask();
    let mut custom_rules = Vec::new();
    if active_mask != 0 {
        for (i, option) in get_custom_options().iter().enumerate() {
            if active_mask & (1 << i) != 0 {
                custom_rules.extend(option.rules());
            }
        }
    }
    ResolvedTransliterationRules {
        trans_options,
        custom_rules,
    }
}
