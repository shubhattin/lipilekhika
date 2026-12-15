import {
  transliterate_text,
  get_active_custom_options,
  type CustomOptionType,
  type CustomOptionList
} from './transliteration/transliterate';
import { getScriptData } from './utils/get_script_data';
import { getNormalizedScriptName } from './utils/lang_list/script_normalization';
import custom_options_json from './custom_options.json';
import { validate_trans_options } from './utils/validate_trans_options';
import { to_well_formed, validate_text } from './utils/validate_input';
import { SCRIPT_LIST, LANG_LIST, ALL_LANG_SCRIPT_LIST } from './utils/lang_list';
import type { ScriptLangType, TransliterateInput, TransliterateOutput } from './types';

export * from './types';

export {
  /**
   * The list of all supported script names
   */
  SCRIPT_LIST,
  /**
   * The list of all supported language names which are mapped to a script
   */
  LANG_LIST,
  /** Lists of all Supported Script/Language */
  ALL_LANG_SCRIPT_LIST,
  /** Get Normalized Script Name */
  getNormalizedScriptName
};
/**
 * Transliterates `text` from `from` to `to`.
 *
 * Synchronous: the script data of all scripts is part of the package, the data of a script is
 * read on its first use.
 * @param text - `string | string[]` — text to transliterate (same options for all items in an array)
 * @param from - The script/language to transliterate from
 * @param to - The script/language to transliterate to
 * @param trans_options - The custom transliteration options to use for the transliteration
 * @returns `string` or `string[]` — same shape as `text`
 */
export function transliterate<T extends TransliterateInput>(
  text: T,
  from: ScriptLangType,
  to: ScriptLangType,
  trans_options_?: CustomOptionType
): TransliterateOutput<T> {
  validate_text(text);
  const trans_options = validate_trans_options(trans_options_);
  const normalized_from = getNormalizedScriptName(from);
  if (!normalized_from) {
    throw new Error(`Invalid script name: ${String(from)}`);
  }
  const normalized_to = getNormalizedScriptName(to);
  if (!normalized_to) {
    throw new Error(`Invalid script name: ${String(to)}`);
  }

  if (normalized_from === normalized_to) {
    return (typeof text === 'string' ? text : [...text]) as TransliterateOutput<T>;
  }

  // a lone surrogate is read as U+FFFD, like the Rust based bindings do
  if (typeof text === 'string') {
    return transliterate_text(to_well_formed(text), normalized_from, normalized_to, trans_options)
      .output as TransliterateOutput<T>;
  }

  return text.map(
    (piece) =>
      transliterate_text(to_well_formed(piece), normalized_from, normalized_to, trans_options)
        .output
  ) as TransliterateOutput<T>;
}

/**
 * This returns the list of all supported custom options for
 * transliterations for the provided script pair
 * @param from_script_name - The script/language to transliterate from
 * @param to_script_name - The script/language to transliterate to
 * @returns The list of all supported custom options for the provided script pair
 */
export function getAllOptions(
  from_script_name: ScriptLangType,
  to_script_name: ScriptLangType
): CustomOptionList[] {
  const normalized_from = getNormalizedScriptName(from_script_name);
  if (!normalized_from) {
    throw new Error(`Invalid script name: ${String(from_script_name)}`);
  }
  const normalized_to = getNormalizedScriptName(to_script_name);
  if (!normalized_to) {
    throw new Error(`Invalid script name: ${String(to_script_name)}`);
  }
  // the text is returned as it is, no option has an effect (Hindi -> Sanskrit)
  if (normalized_from === normalized_to) return [];
  const from_script_data = getScriptData(normalized_from);
  const to_script_data = getScriptData(normalized_to);
  return Object.keys(
    get_active_custom_options(
      from_script_data,
      to_script_data,
      Object.fromEntries(Object.keys(custom_options_json).map((key) => [key, true]))
    )
  ) as CustomOptionList[];
}

/**
 * This returns the schwa deletion characteristic of the script provided.
 * It is the property in which a inherent vowel 'a' (अ) is added to
 * the end of vyanjana (consonant) characters.
 * @returns `true` / `false` for a Brahmic script, `null` for the others
 */
export function getSchwaStatusForScript(script_name: ScriptLangType): boolean | null {
  const normalized_name = getNormalizedScriptName(script_name);
  if (!normalized_name) {
    throw new Error(`Invalid script name: ${String(script_name)}`);
  }
  const script_data = getScriptData(normalized_name);
  if (script_data.script_type === 'brahmic') {
    return script_data.schwa_property;
  } else {
    return null;
  }
}
