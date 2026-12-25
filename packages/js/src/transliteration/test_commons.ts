import { z } from 'zod';
import type { script_and_lang_list_type, script_list_type } from '../utils/lang_list';
import { getScriptData } from '../utils/get_script_data';
import { create_ctx } from './context';
import { TYPING_ALIASES } from './helpers';
import { output_text } from './output_buffer';
import { new_checkpoints, transliterate_typing } from './transliterate';
import { createTypingContext } from '../typing';

export const TAMIL_EXTENDED_SUPERSCRIPT_NUMBERS = ['²', '³', '⁴'] as const;
export const VEDIC_SVARAS = ['॒', '॑', '᳚', '᳛'] as const;

export const TestDataTypeSchema = z.object({
  index: z.number(),
  from: z.string(),
  to: z.string(),
  input: z.string(),
  output: z.string(),
  reversible: z.boolean().optional(),
  todo: z.boolean().optional(),
  options: z.record(z.string(), z.boolean()).optional()
});

export const typing_test_data_schema = z.object({
  index: z.number(),
  text: z.string(),
  output: z.string(),
  script: z.string(),
  preserve_check: z.boolean().optional(),
  todo: z.boolean().optional(),
  options: z.record(z.string(), z.any()).optional().nullable()
});

type Options = Parameters<typeof createTypingContext>[1];
export function emulateTyping(
  text: string,
  typing_lang: script_and_lang_list_type,
  options?: Options
) {
  const ctx = createTypingContext(typing_lang, options);
  let result = '';
  for (const char of text) {
    const { diff_add_text, to_delete_chars_count } = ctx.takeKeyInput(char);
    if (to_delete_chars_count > 0) {
      result = result.slice(0, -to_delete_chars_count);
    }
    result += diff_add_text;
  }
  return result;
}

/** All of the keys typed so far, transliterated at once
 * @param starts_in_word the key typed before them is a letter of the same word */
export const type_at_once = (
  input: string,
  to: script_list_type,
  options = { useNativeNumerals: true, includeInherentVowel: false },
  starts_in_word = false
) => {
  const ctx = create_ctx(getScriptData('Normal'), getScriptData(to), true);
  ctx.use_native_numerals = options.useNativeNumerals;
  ctx.include_inherent_vowel = options.includeInherentVowel;
  ctx.starts_in_word = starts_in_word;
  const aliases = TYPING_ALIASES[to] ?? {};
  const text = Array.from(input, (key) => aliases[key] ?? key).join('');
  const context_length = transliterate_typing(ctx, text, new_checkpoints().end, new_checkpoints());
  return { output: output_text(), context_length };
};

export const patch_old_tamil_extended_vedic_text = (text: string) => {
  for (const svara of VEDIC_SVARAS) {
    for (const num of TAMIL_EXTENDED_SUPERSCRIPT_NUMBERS) {
      text = text.replaceAll(num + svara, svara + num);
    }
  }
  return text;
};
