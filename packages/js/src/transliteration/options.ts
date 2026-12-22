import type { ScriptData } from '../utils/get_script_data';
import custom_options_json from '../custom_options.json';
import type {
  CustomOptionKey,
  TransOptionsType
} from '@lipilekhika/script-data/custom_options_input';

export type CustomOptionList = CustomOptionKey;
export type CustomOptionType = Partial<Record<CustomOptionList, boolean>>;

/** The rules of the enabled custom options, flattened into one list */
export type CustomRulesType = TransOptionsType[keyof TransOptionsType]['rules'];
export type CustomRule = CustomRulesType[number];

/** Whether an option is for a script: of the type (`all`: every one) or one of the names */
const is_for_script = (
  { script_type, script_name }: ScriptData,
  type: 'brahmic' | 'other' | 'all' | undefined,
  names: readonly string[] | undefined
): boolean => type === 'all' || type === script_type || !!names?.includes(script_name);

/**
 * Returns the active custom options to applied based on the `from` and `to` script information
 */
export const get_active_custom_options = (
  from: ScriptData,
  to: ScriptData,
  input_options?: Record<string, boolean>
): CustomOptionType => {
  const active_custom_options: CustomOptionType = {};
  for (const [key, enabled] of Object.entries(input_options ?? {})) {
    if (!Object.hasOwn(custom_options_json, key)) continue;
    const option = custom_options_json[
      key as CustomOptionList
    ] as TransOptionsType[keyof TransOptionsType];
    if (
      is_for_script(from, option.from_script_type, option.from_script_name) &&
      is_for_script(to, option.to_script_type, option.to_script_name)
    )
      active_custom_options[key as CustomOptionList] = enabled;
  }
  return active_custom_options;
};

const EMPTY_RESOLVED_RULES: { trans_options: CustomOptionType; custom_rules: CustomRulesType } =
  Object.freeze({
    trans_options: Object.freeze({}) as CustomOptionType,
    custom_rules: Object.freeze([]) as unknown as CustomRulesType
  });

/** Resolve active options + flattened rule list once, so hot paths can reuse it. */
export const resolve_transliteration_rules = (
  from_script_data: ScriptData,
  to_script_data: ScriptData,
  transliteration_input_options?: CustomOptionType
): { trans_options: CustomOptionType; custom_rules: CustomRulesType } => {
  // The overwhelmingly common API call has no custom options. Avoid scanning
  // custom-option data when every option is necessarily disabled.
  if (!transliteration_input_options) return EMPTY_RESOLVED_RULES;
  const trans_options = get_active_custom_options(
    from_script_data,
    to_script_data,
    transliteration_input_options
  );
  const custom_rules = Object.keys(trans_options).flatMap((key) =>
    trans_options[key as CustomOptionList] === true
      ? (custom_options_json[key as CustomOptionList]
          .rules as TransOptionsType[keyof TransOptionsType]['rules'])
      : []
  );
  return { trans_options, custom_rules };
};
