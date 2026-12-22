/**
 * Step 1 of the transliteration: the entry of the text to krama map to read at a position.
 *
 * The map holds the texts of more than one character (and the ones that do not map to a single
 * krama entry). Every entry lists the characters that can continue it (`next_cps`), the scan
 * follows them to the longest text. It does not back out of a longer text, the few cases where the
 * longest text is not the one to read are handled here (and in `text_map.ts`) by name.
 */
import { LIST_KIND_MATRA, LIST_KIND_SVARA, type ScriptData } from '../utils/get_script_data';
import { DIRECT_KRAMA_FLAG, prev_index } from '../utils/get_script_data/char_table';
import { MODE_OTHER_TO_BRAHMIC, type TransliterateCtx } from './context';
import { ta_ext_match_with_superscript, ta_ext_split_before_halant_matra } from './tamil_ext';
import { has_output, next_text, sign_has_base, split_before_mark, split_om } from './text_map';
import {
  cp_at,
  cp_width,
  ends_with_vyanjana,
  find_krama,
  is_latin_combining_mark,
  is_superscript,
  is_word_cp,
  krama_kind,
  OM_KRAMA_INDEX
} from './helpers';

/**
 * Whether the character at `index` is not read by itself but starts a longer text that is. The
 * Sinhala ZWJ + al-lakuna `‍්` is a halant, while the ZWJ by itself is a custom script character.
 */
export function only_read_in_longer_text(
  script_data: ScriptData,
  text: string,
  index: number
): boolean {
  const { map } = script_data;
  let cp = cp_at(text, index);
  const char = String.fromCodePoint(cp);
  let match_index = map.by_text.get(char) ?? -1;
  if (find_krama(script_data, char) !== -1 || has_output(map.kramas[match_index])) return false;
  while (true) {
    index += cp_width(cp);
    cp = cp_at(text, index);
    match_index = next_text(map, match_index, cp);
    if (match_index === -1) return false;
    if (has_output(map.kramas[match_index])) return true;
  }
}

/**
 * Follows the `next_cps` of the entries of the map to the longest text.
 *
 * In a vyanjana + vowel context the last text which is a single vowel (svara / mAtrA) is kept, the
 * match goes back to it if a longer text is something else, eg: for kAUM :- काऊं
 *
 * While a Tamil-Extended superscript is being skipped (`ctx.ta_ext_skip_index`) it is left out of
 * the text, usage example: க்⁴ரு² -> ghR
 *
 * @param match_index the entry of the first character
 * @param end index after it
 * @returns index in `ctx.map`, `-1` if no match
 */
function scan_longest_match(ctx: TransliterateCtx, match_index: number, end: number): number {
  const { text, map, from } = ctx;
  const start = ctx.pos;
  const first_end = end;
  let vowel_index = -1;
  const check_vowels = ctx.mode === MODE_OTHER_TO_BRAHMIC && ends_with_vyanjana(ctx.prev_items);

  while (true) {
    let cp = cp_at(text, end);
    if (ctx.ta_ext_skip_index !== -1 && is_superscript(cp)) {
      if (end !== ctx.ta_ext_skip_index) match_index = next_text(map, match_index, cp);
      if (match_index === -1) return -1;
      cp = cp_at(text, ++end);
    }

    if (check_vowels) {
      const kind = krama_kind(ctx.to, map.single_krama[match_index]);
      if (kind === LIST_KIND_SVARA || kind === LIST_KIND_MATRA) vowel_index = match_index;
      else if (vowel_index !== -1 && map.kramas[match_index] !== null) return vowel_index;
    }

    const next_cps = map.next_cps[match_index];
    if (ctx.is_from_tamil_ext && next_cps !== null) {
      const matched_text = map.texts[match_index];
      let index = ta_ext_match_with_superscript(ctx, next_cps, matched_text, end);
      if (index === -1 && cp !== -1 && !next_cps.includes(cp))
        index = ta_ext_split_before_halant_matra(from, text, matched_text, end);
      if (index !== -1) return index;
    }

    const next_index = next_text(map, match_index, cp);
    if (next_index === -1) break;
    match_index = next_index;
    end += cp_width(cp);
  }
  if (
    end > first_end &&
    from.script_type === 'other' &&
    is_latin_combining_mark(cp_at(text, end))
  ) {
    const head_index = split_before_mark(map, text, start, end);
    if (head_index !== -1) return head_index;
  }
  return match_index;
}

/**
 * Step 1: the entry of the map to read at `ctx.pos`
 *
 * Only reads the context, but for its own results: from Tamil-Extended a superscript read with
 * the match is given in `ctx.matched_superscript_index` / `ctx.matched_superscript_detached`
 * (the loop then skips it), also when the match itself is dropped here.
 *
 * @param first_index what the first character starts, from `ctx.map.chars`
 * @param end index after the first character
 * @returns index in `ctx.map`, `-1` if no match
 */
export function match_text_to_krama(
  ctx: TransliterateCtx,
  first_index: number,
  end: number
): number {
  ctx.matched_superscript_index = -1;
  ctx.matched_superscript_detached = false;
  if (first_index >= DIRECT_KRAMA_FLAG) return -1;
  const { text, map, pos } = ctx;
  const match_index = scan_longest_match(ctx, first_index, end);
  if (match_index === -1) return -1;
  if (
    match_index === ctx.from.dead_consonant_sign_index &&
    ctx.typing_map === null &&
    !sign_has_base(ctx.from, text, pos)
  )
    // a sign written as a dead consonant (Tamil anusvAra ம்) with no syllable to go with (the start
    // of a word, after a halant): only the consonant is read (in Step 2), the halant next
    return -1;
  if (
    ctx.om_only_at_word_start &&
    map.single_krama[match_index] === OM_KRAMA_INDEX &&
    pos > 0 &&
    is_word_cp(cp_at(text, prev_index(text, pos)))
  )
    return split_om(map, match_index);
  return match_index;
}
