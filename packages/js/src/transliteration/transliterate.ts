/**
 * The transliteration core.
 *
 * `transliterate_text_core` reads the input once, character by character:
 *
 * 1. The input is prepared: the typing aliases, then the custom rules that are a plain replace
 *    on the input (`apply_custom_replace_rules`).
 * 2. A character that is copied as it is (space, punctuation, an ASCII digit when native
 *    numerals are off, a preserved custom character) is emitted and the loop goes on.
 * 3. Step 1 (`matcher.ts`): the longest text of the text to krama map at this position.
 *    `emit_match` writes its krama in the target script.
 * 4. Step 2 (`emit_krama_char`): a character without a match (or a match without a krama of its
 *    own) is looked up in the krama array directly. An unknown character is copied.
 * 5. Before every item is written `prev_context_cleanup` (`context.ts`) looks at the last items
 *    (`prev_context`): between a brahmic and an `other` script the inherent vowel, the halant
 *    and the mAtrA form of a vowel depend on what came before (`ContextMode`).
 * 6. After every match the custom rules of the enabled options are applied on the end of the
 *    result (`custom_rules.ts`), and at the end the ones that are a plain replace on the output.
 *
 * Tamil-Extended has its own handling in Step 1 and when writing (`tamil_ext.ts`).
 */
import {
  LIST_KIND_ANYA,
  LIST_KIND_MATRA,
  LIST_KIND_NONE,
  LIST_KIND_VYANJANA,
  KRAMA_FLAG_HALANT,
  getScriptData,
  type ScriptData
} from '../utils/get_script_data';
import { DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG } from '../utils/get_script_data/char_table';
import type { script_list_type } from '../utils/lang_list';
import {
  resolve_transliteration_rules,
  type CustomOptionType,
  type CustomRulesType
} from './options';
import { apply_custom_replace_rules, apply_custom_trans_rules } from './custom_rules';
import {
  clear_context,
  create_transliterate_ctx,
  emit,
  flush_prev_context,
  prev_context_cleanup,
  result_ends_with_superscript,
  MODE_BRAHMIC_TO_OTHER,
  MODE_NONE,
  MODE_OTHER_TO_BRAHMIC,
  type TransliterateCtx
} from './context';
import { match_text_to_krama, only_read_in_longer_text } from './matcher';
import { emit_krama_after_superscript, ta_ext_unconsumed_superscript_units } from './tamil_ext';
import {
  new_checkpoint,
  transliterate_from_brahmic_fast,
  transliterate_from_other_fast,
  transliterate_typing_fast,
  typing_context_length
} from './fast_paths';
import { out_text } from './output_buffer';
import { has_output } from './text_map';
import {
  applyTypingInputAliases,
  cp_at,
  cp_width,
  find_krama,
  is_superscript,
  krama_kind,
  krama_matra,
  krama_text,
  ZWJ,
  ZWNJ
} from './helpers';

export {
  get_active_custom_options,
  resolve_transliteration_rules,
  type CustomOptionList,
  type CustomOptionType
} from './options';
export { apply_custom_replace_rules } from './custom_rules';

/**
 * Options of the core transliterator call (not the custom transliteration options).
 *
 * Not available on the main `transliterate` function of the `index.ts`, which uses the
 * `normal_to_brahmic:keep_ascii_numerals` and `normal_to_brahmic:include_inherent_vowel`
 * custom options instead (either one turns the behaviour on).
 */
type TransliterationFnOptions = {
  /** This enables typing mode, returns a context length which will be used to clear the external context */
  typing_mode?: boolean;
  /** Use native numerals in transliteration/typing */
  useNativeNumerals?: boolean;
  /** Include inherent vowels(schwa character) in transliteration/typing
   * @default false
   */
  includeInherentVowel?: boolean;
};

/**
 * In Preserve mode, first check if the character is a custom script character
 * (unless it starts a longer text, the Sinhala ZWJ + al-lakuna `‍්` is a halant)
 * @returns `true` when the character was a custom script character (written as its Normal key)
 */
function emit_preserved_custom_char(ctx: TransliterateCtx, char: string): boolean {
  const typing_map = ctx.preserved_chars_map!;
  const custom_char = typing_map.custom_chars.filter(([text]) => text === char).pop();
  if (custom_char === undefined || only_read_in_longer_text(ctx.from, ctx.text, ctx.pos))
    return false;
  const [, back_ref, kind] = custom_char;
  prev_context_cleanup(ctx, char, kind);
  emit(ctx, typing_map.texts[back_ref ?? -1] ?? '');
  return true;
}

/** brahmic -> other: the `ListKind` that stands for a match of the brahmic text */
function source_kind_of_match(ctx: TransliterateCtx, fallback_kind: number, krama: number[]) {
  const { from } = ctx;
  if (fallback_kind !== LIST_KIND_NONE) return fallback_kind;
  // if otherwise then follow the the last kram ref
  // use last as that is prev which will be used to decide svara or vyanjana
  // This condition very well may change in the future so be careful
  const first_kind = krama_kind(from, krama[0]);
  if (!ctx.is_from_tamil_ext) return first_kind;
  const kinds = krama.map((krama_index) => krama_kind(from, krama_index));
  // if mixture of vyanjana and mAtrA then return anya type
  if (kinds.includes(LIST_KIND_MATRA) && kinds.includes(LIST_KIND_VYANJANA)) return LIST_KIND_ANYA;
  return kinds.includes(LIST_KIND_NONE) ? kinds[kinds.length - 1] : first_kind;
}

/**
 * The context update for a match with a krama, by the mode.
 * @returns `true` when the cleanup already wrote the item (as the mAtrA of the vyanjana before)
 */
function update_context_for_match(
  ctx: TransliterateCtx,
  matched_text: string,
  fallback_kind: number,
  has_next: boolean,
  krama: number[]
): boolean {
  const { from, to, mode } = ctx;
  if (mode === MODE_NONE) return false;
  // A match which is the halant is passed as the halant itself, so that the cleanup does not add
  // an inherent vowel or a second halant before it: a halant variant matched as a whole (Sinhala
  // al-lakuna + ZWJ `්‍`, ක්‍ෂ -> kSha, not kaSha), or the halant typed by its own key (`.h`,
  // k.h -> क्, not क््)
  const item_text =
    krama.length === 1 &&
    (mode === MODE_BRAHMIC_TO_OTHER ? from : to).krama_flags[krama[0]] & KRAMA_FLAG_HALANT
      ? ctx.halant
      : matched_text;
  if (mode === MODE_BRAHMIC_TO_OTHER)
    return prev_context_cleanup(ctx, item_text, source_kind_of_match(ctx, fallback_kind, krama));
  if (mode === MODE_OTHER_TO_BRAHMIC)
    return prev_context_cleanup(
      ctx,
      item_text,
      fallback_kind || krama_kind(to, krama[0]),
      fallback_kind ? -1 : krama_matra(to, krama[0]),
      has_next,
      ctx.is_to_tamil_ext &&
        is_superscript(
          krama_text(to, krama[krama.length - 1])
            .slice(-1)
            .charCodeAt(0)
        )
    );
  return prev_context_cleanup(ctx, matched_text, LIST_KIND_NONE, -1, has_next);
}

/**
 * Writes the krama of a match (which are not in the context already). The rules that can apply
 * inside a match see every piece of it, not only the last: Romanized sh (स्ह) -> ස්‍හ with the
 * Sinhala conjunct ZWJ, Sinhala ඟ (ङ्ग) -> nga, or -> ंग with the anusvAra option
 */
function emit_krama(ctx: TransliterateCtx, krama: number[], match_start: number) {
  if (result_ends_with_superscript(ctx)) {
    emit_krama_after_superscript(ctx, krama);
    return;
  }
  for (let i = 0; i < krama.length; i++) {
    const piece = krama_text(ctx.to, krama[i]);
    emit(ctx, piece);
    if (ctx.has_in_match_rules && piece !== '' && i < krama.length - 1)
      apply_custom_trans_rules(ctx, match_start, ctx.pos, krama.slice(0, i + 1), krama[i + 1]);
  }
}

/**
 * Writes the match of Step 1 and advances over it.
 * @returns `false` when the entry has no krama of its own: its text is read in Step 2
 */
function emit_match(ctx: TransliterateCtx, match_index: number): boolean {
  const { map, typing_map } = ctx;
  const matched_text = map.texts[match_index];
  const krama = map.kramas[match_index];
  const has_next = map.next_cps[match_index] !== null;
  const match_start = ctx.pos;
  // we have to componsate for the superscript number's length
  ctx.pos += matched_text.length - ta_ext_unconsumed_superscript_units(ctx, matched_text, krama);
  const custom_back_ref = typing_map?.custom_back_ref[match_index] ?? -1;
  if (custom_back_ref >= 0) {
    // A key of the typing map that is a custom script character of the target script
    const [text, , kind] = typing_map!.custom_chars[custom_back_ref];
    // cleanup first, so a pending halant goes before the custom character
    // (kqq -> क्q, k.qSha -> क्‍ष)
    // custom characters are never svara/mAtrA, so cleanup never emits them itself
    prev_context_cleanup(ctx, matched_text, kind, -1, has_next);
    emit(ctx, text);
    return true;
  }
  if (krama === null) return false;
  if (has_output(krama)) {
    const fallback_kind = map.fallback_kind[match_index];
    if (!update_context_for_match(ctx, matched_text, fallback_kind, has_next, krama))
      emit_krama(ctx, krama, match_start);
    apply_custom_trans_rules(ctx, match_start, ctx.pos, krama);
    return true;
  }
  // Only the start of longer texts (like `c` of `ch` or `S` of `Sh`), emitted as it is.
  // Cleanup first, so a pending halant goes before the text (kc -> क्c)
  if (ctx.typing_mode) prev_context_cleanup(ctx, matched_text, LIST_KIND_NONE, -1, has_next);
  else end_context(ctx, matched_text);
  emit(ctx, matched_text);
  return true;
}

/** Before a text that is copied: what the context still owes, then it is empty (`kca` -> क्cअ) */
function end_context(ctx: TransliterateCtx, text: string) {
  if (ctx.mode === MODE_NONE) return;
  prev_context_cleanup(ctx, text, LIST_KIND_NONE);
  clear_context(ctx);
}

/**
 * Step 2: a text without a match, or without a krama of its own (`match_index`), read as the
 * krama with the same text. It is already advanced over.
 */
function emit_krama_text(
  ctx: TransliterateCtx,
  text: string,
  krama_index: number,
  has_next: boolean
) {
  const { mode } = ctx;
  if (krama_index === -1) {
    // text not matched so ignore and return as it is
    // A ZWJ / ZWNJ only changes how a Brahmic text is shown (a conjunct, half form or the
    // eyelash ra र‍्), it is not written in Normal / Romanized and does not end the syllable:
    // क्‍ष and क‍्ष are kSha (were k‍Sha and ka‍Sha)
    if (mode === MODE_BRAHMIC_TO_OTHER && (text === ZWJ || text === ZWNJ)) return;
    end_context(ctx, text);
    emit(ctx, text);
    return;
  }
  let is_written = false;
  if (mode === MODE_BRAHMIC_TO_OTHER || mode === MODE_OTHER_TO_BRAHMIC) {
    const brahmic_side = mode === MODE_BRAHMIC_TO_OTHER ? ctx.from : ctx.to;
    is_written = prev_context_cleanup(
      ctx,
      text,
      krama_kind(brahmic_side, krama_index),
      krama_matra(brahmic_side, krama_index)
    );
  } else if (mode !== MODE_NONE) {
    // Typing into an `other` script: a key with no krama in the typing map (Romanized `sh` /
    // `ch`, prefixes of `shh` / `sh^` / `chh`) is resolved here. Pass its `next` as in Step 1,
    // so the context is kept while more keys can follow (else `shh` at the start of a word
    // comes out as `śh`), and cleared like in Step 1 when none can.
    prev_context_cleanup(ctx, text, LIST_KIND_NONE, -1, has_next);
  }
  if (!is_written) {
    if (result_ends_with_superscript(ctx)) emit_krama_after_superscript(ctx, [krama_index]);
    else emit(ctx, krama_text(ctx.to, krama_index));
  }
}

/**
 * Synchronous version for low latency use cases
 *
 * Like typing. (`context_length` is only for typing mode, the fast paths do not count it else.)
 */
export const transliterate_text_core = (
  text: string,
  from: ScriptData,
  to: ScriptData,
  trans_options: CustomOptionType,
  custom_rules: CustomRulesType,
  options?: TransliterationFnOptions
) => {
  const typing_mode = options?.typing_mode === true;
  const use_native_numerals =
    options?.useNativeNumerals !== false &&
    trans_options['normal_to_brahmic:keep_ascii_numerals'] !== true;
  const include_inherent_vowel =
    options?.includeInherentVowel === true ||
    trans_options['normal_to_brahmic:include_inherent_vowel'] === true;
  if (typing_mode) {
    if (from.script_name !== 'Normal')
      throw new Error('Typing mode is only supported with Normal script as the input');
    text = applyTypingInputAliases(text, to.script_name);
  }
  text = apply_custom_replace_rules(text, from, custom_rules, 'input');

  if (
    custom_rules.length > 0 ||
    from.script_name === 'Tamil-Extended' ||
    // (`Normal` has no typing map)
    (typing_mode && to.script_name === 'Normal') ||
    trans_options['normal_to_all:use_typing_chars'] === true ||
    trans_options['all_to_normal:preserve_specific_chars'] === true ||
    trans_options['all_to_sinhala:use_conjunct_enabling_halant'] === true
  )
    return transliterate_text_core_generic(
      text,
      from,
      to,
      trans_options,
      custom_rules,
      typing_mode,
      use_native_numerals,
      include_inherent_vowel
    );
  if (typing_mode) {
    const length = transliterate_typing_fast(
      text,
      new_checkpoint(),
      from,
      to,
      use_native_numerals,
      include_inherent_vowel
    );
    return { output: out_text(0, length), context_length: typing_context_length() };
  }
  const output =
    from.script_type === 'brahmic'
      ? transliterate_from_brahmic_fast(text, from, to, use_native_numerals)
      : transliterate_from_other_fast(text, from, to, use_native_numerals, include_inherent_vowel);
  return { output, context_length: 0 };
};

/** Generic transliteration loop (used for custom rules, Tamil-Extended, and tests). */
export const transliterate_text_core_generic = (
  text: string,
  from: ScriptData,
  to: ScriptData,
  trans_options: CustomOptionType,
  custom_rules: CustomRulesType,
  typing_mode: boolean,
  use_native_numerals: boolean,
  include_inherent_vowel: boolean
) => {
  const ctx = create_transliterate_ctx(
    text,
    from,
    to,
    trans_options,
    custom_rules,
    typing_mode,
    use_native_numerals,
    include_inherent_vowel
  );
  const { map } = ctx;

  while (ctx.pos < text.length) {
    /** start index of the current character */
    const start = ctx.pos;
    const cp = cp_at(text, start);
    const end = start + cp_width(cp);

    // a Tamil-Extended superscript that was read with a match before it
    if (ctx.ta_ext_skip_index !== -1 && start >= ctx.ta_ext_skip_index) {
      ctx.ta_ext_skip_index = -1;
      ctx.pos = end;
      continue;
    }
    const first_index = map.chars.get(cp);
    if (first_index === SKIP_CHAR_TAG) {
      // blank spaces and punctuation, they also end the context
      const char = text.substring(start, end);
      ctx.pos = end;
      end_context(ctx, char);
      emit(ctx, char);
      continue;
    }
    if (!use_native_numerals && cp >= 0x30 && cp <= 0x39) {
      ctx.pos = end;
      // cleanup first, so a pending halant/schwa goes before the digit (k0 -> क्0)
      if (ctx.mode !== MODE_NONE) prev_context_cleanup(ctx, text[start], LIST_KIND_NONE);
      emit(ctx, text[start]);
      continue;
    }
    if (
      ctx.preserved_chars_map !== null &&
      emit_preserved_custom_char(ctx, text.substring(start, end))
    ) {
      ctx.pos = end;
      continue;
    }

    // Step 1: Search for the character in the text to krama map
    const match_index = match_text_to_krama(ctx, first_index, end);
    // a Tamil-Extended superscript read with the match is skipped when the loop gets there
    if (ctx.matched_superscript_index !== -1) ctx.ta_ext_skip_index = ctx.matched_superscript_index;
    if (match_index !== -1) {
      if (emit_match(ctx, match_index)) continue;
    } else {
      ctx.pos = end;
    }

    // Step 2: Search for it in the krama texts
    const item = match_index === -1 ? text.substring(start, end) : map.texts[match_index];
    let krama_index: number;
    if (match_index !== -1) krama_index = map.fallback_krama_idx[match_index];
    else if (first_index >= DIRECT_KRAMA_FLAG)
      krama_index = first_index > SKIP_CHAR_TAG ? -1 : first_index & 0x7fff;
    else krama_index = find_krama(from, item);
    emit_krama_text(
      ctx,
      item,
      krama_index,
      match_index !== -1 && map.next_cps[match_index] !== null
    );
    // (the start given to the rules is one character before the end, as it always was: for a
    // match of several characters without krama that is not the start of the match)
    if (krama_index !== -1)
      apply_custom_trans_rules(ctx, ctx.pos - (end - start), ctx.pos, [krama_index]);
  }
  // the inherent vowel / halant of a last vyanjana
  flush_prev_context(ctx);

  return {
    output: apply_custom_replace_rules(ctx.result.join(''), to, custom_rules, 'output'),
    /** Can be used to manage context while using the typing feature.
     * If this is 0, the external context can be cleared
     */
    context_length: ctx.prev_count
  };
};

/** Transliterates `text`, getting the script data of both scripts (built on first use) */
export const transliterate_text = (
  text: string,
  from_script_name: script_list_type,
  to_script_name: script_list_type,
  transliteration_input_options?: CustomOptionType,
  options?: TransliterationFnOptions
) => {
  const from = getScriptData(from_script_name);
  const to = getScriptData(to_script_name);
  // Keep only the custom options active for this script pair and flatten the rules of the
  // enabled ones into one list: the core reads these, not the input options.
  const { trans_options, custom_rules } = resolve_transliteration_rules(
    from,
    to,
    transliteration_input_options
  );
  return transliterate_text_core(text, from, to, trans_options, custom_rules, options);
};
