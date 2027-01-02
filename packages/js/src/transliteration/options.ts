import { typing_map_of, type ScriptData } from '../utils/get_script_data';
import { read_typing_chars, type Ctx } from './context';
import { ZWJ } from './helpers';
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
 * Returns the active custom options to be applied based on the `from` and `to` script information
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

/** Sets what the enabled options which are for the script pair of `ctx` change */
export function set_options(ctx: Ctx, input_options: CustomOptionType) {
  const options = get_active_custom_options(ctx.from, ctx.to, input_options);
  const enabled = (Object.keys(options) as CustomOptionList[]).filter((key) => options[key]);
  const custom_rules: CustomRulesType = enabled.flatMap(
    (key): CustomRulesType => (custom_options_json as TransOptionsType)[key].rules
  );
  if (custom_rules.length > 0) ctx.custom_rules = custom_rules;
  ctx.use_native_numerals = !options['normal_to_brahmic:keep_ascii_numerals'];
  ctx.include_inherent_vowel = options['normal_to_brahmic:include_inherent_vowel'] === true;
  if (options['normal_to_all:use_typing_chars']) read_typing_chars(ctx);
  if (options['all_to_normal:preserve_specific_chars'])
    ctx.preserved_chars_map = typing_map_of(ctx.from);
  if (options['all_to_sinhala:use_conjunct_enabling_halant']) ctx.joiner += ZWJ;
}
