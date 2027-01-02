/**
 * Step 1 of the transliteration: the entry of the text to krama map to read at a position.
 *
 * The map holds the texts of more than one character (and the ones that do not map to a single
 * krama entry). Every entry lists the characters that can continue it (`next_cps`), `walk` follows
 * them to the longest text. It does not back out of a longer text, the few cases where the longest
 * text is not the one to read are handled here by name.
 */
import {
  LIST_KIND_MATRA,
  LIST_KIND_SVARA,
  LIST_KIND_VYANJANA,
  type ScriptData,
  type TextMap
} from '../utils/get_script_data';
import { prev_index } from '../utils/get_script_data/char_table';
import { MODE_OTHER_TO_BRAHMIC, type Ctx } from './context';
import { ta_ext_walk } from './tamil_ext';
import {
  cp_at,
  cp_width,
  ends_with_vyanjana,
  find_krama,
  is_latin_combining_mark,
  is_om_only_at_word_start,
  is_vedic_svara,
  is_word_cp,
  krama_kind,
  next_text,
  OM_KRAMA_INDEX
} from './helpers';

/** The text is read as some krama, it is not only the start of longer texts (`c` of `ch`) */
export const has_output = (krama: readonly number[]): boolean =>
  krama.length > 1 || (krama.length === 1 && krama[0] !== -1);

/** The text `index` of the map has kramas of its own, and no part of it is only the start of a longer
 * text */
export const is_fully_read = ({ has_krama, kramas }: TextMap, index: number): boolean =>
  index !== -1 && has_krama[index] && !kramas[index].includes(-1);

/** The krama of a text of the map which is read as exactly one of its own, else `-1` */
const single_krama = ({ has_krama, kramas }: TextMap, index: number): number =>
  has_krama[index] && kramas[index].length === 1 ? kramas[index][0] : -1;

/**
 * Whether the text before `index` is a syllable that a sign written as a dead consonant (the
 * Tamil anusvAra ம், see `dead_consonant_sign_index`) can go with: a vyanjana (with its inherent
 * vowel), a svara or a mAtrA, looking past Vedic svaras. Else (the start of a word, after a
 * halant, a digit or a sign) it is the consonant + halant (ஸாத்ம்ய -> सात्म्य, not सात्ंय).
 */
function sign_has_base(script_data: ScriptData, text: string, index: number): boolean {
  let end = index;
  let prev = prev_index(text, end);
  while (is_vedic_svara(cp_at(text, prev))) {
    end = prev;
    prev = prev_index(text, end);
  }
  if (prev < 0) return false;
  let krama_index = find_krama(script_data, String.fromCodePoint(cp_at(text, prev)));
  if (krama_index === -1 && prev > 0) {
    // a vowel sign or vowel written as its parts (ௌ as ெ + ௗ): the text of the last two
    const { by_text, kramas } = script_data.map;
    const map_index = by_text.get(text.substring(prev_index(text, prev), end)) ?? -1;
    krama_index = kramas[map_index]?.at(-1) ?? -1;
  }
  const kind = krama_kind(script_data, krama_index);
  return kind === LIST_KIND_VYANJANA || kind === LIST_KIND_SVARA || kind === LIST_KIND_MATRA;
}

/**
 * Decomposed (NFD) text, a combining mark is at `end`: a letter is its base + combining marks (ī is
 * i + U+0304), and the base can continue the letter before it (a + i is ai, k + h is kh). When the
 * match `start..end` cannot take the mark but its last letter can, the match stops before that
 * letter: kaī is k a ī (कई), not kai + U+0304
 *
 * @returns index in the map of the match without its last letter, `-1` if this is not the case
 */
function split_before_mark(map: TextMap, text: string, start: number, end: number): number {
  const last = prev_index(text, end);
  const head = map.by_text.get(text.substring(start, last)) ?? -1;
  return is_fully_read(map, head) && map.by_text.has(text.substring(last, end + 1)) ? head : -1;
}

/**
 * ॐ inside a word (after a letter) is read as the letters of its text, the longest part of it
 * which is read: IAST logoṃ is लोगों, SLP1 jAUM जाऊं (to a brahmic script the same is done
 * after a vyanjana)
 *
 * @param index the text of ॐ in the map
 * @returns the one of that part
 */
function split_om(map: TextMap, index: number): number {
  const om = map.texts[index];
  for (let end = prev_index(om, om.length); end > 0; end = prev_index(om, end)) {
    const part = map.by_text.get(om.substring(0, end)) ?? -1;
    if (is_fully_read(map, part)) return part;
  }
  return index;
}

/**
 * After a vyanjana, a match that starts with a vowel and then becomes something else (`kAUM`: `A`
 * `AU` `AUM` = ॐ) is read only up to that vowel.
 *
 * Only for a match without a single krama, or ॐ (`0`): no other one is past a vowel and something
 * else (checked for every map in `engine.test.ts`).
 *
 * @returns the entry of the vowel, `-1` if the match is kept
 */
function retract_to_vowel({ map, text, to, pos: end }: Ctx, index: number, pos: number): number {
  let vowel = -1;
  while (index !== -1 && pos <= end) {
    const kind = krama_kind(to, single_krama(map, index));
    if (kind === LIST_KIND_SVARA || kind === LIST_KIND_MATRA) vowel = index;
    else if (vowel !== -1 && map.has_krama[index]) return vowel;
    const cp = cp_at(text, pos);
    index = next_text(map, index, cp);
    pos += cp_width(cp);
  }
  return -1;
}

/**
 * From an `other` script: the entry to read when the longest match, of several characters, is not
 * the one. `ctx.pos` is after the match.
 *
 * @param index the match, which starts at `start` with the entry `first_index` (up to `first_end`)
 */
function shorten_match(
  ctx: Ctx,
  index: number,
  start: number,
  first_index: number,
  first_end: number
): number {
  const { text, map, from, to, pos: end } = ctx;
  const krama = single_krama(map, index);
  let shorter = -1;
  if (krama <= 0 && ctx.mode === MODE_OTHER_TO_BRAHMIC && ends_with_vyanjana(ctx.prev_items))
    shorter = retract_to_vowel(ctx, first_index, first_end);
  if (shorter === -1 && is_latin_combining_mark(text.charCodeAt(end)))
    shorter = split_before_mark(map, text, start, end);
  if (
    shorter === -1 &&
    krama === OM_KRAMA_INDEX &&
    is_om_only_at_word_start(from, to) &&
    (start === 0 ? ctx.starts_in_word : is_word_cp(text.codePointAt(prev_index(text, start))!))
  ) {
    // (the next key can change where it is split, see `transliterate_typing`)
    ctx.is_om_split_at_end = end === text.length;
    shorter = split_om(map, index);
  }
  if (shorter === -1) return index;
  ctx.pos = start + map.texts[shorter].length;
  return shorter;
}

/**
 * Step 1: the entry of the map to read, `ctx.pos` is moved to the end of its text.
 *
 * @param first_index the entry of the first character
 * @param start index of the first character, `ctx.pos` is after it
 * @returns index in `ctx.map`, `-1` if only the first character is read (in Step 2)
 */
export function match_text_to_krama(ctx: Ctx, first_index: number, start: number): number {
  const { text, map, from } = ctx;
  const first_end = ctx.pos;
  let index = first_index;
  if (from.is_tamil_ext) index = ta_ext_walk(ctx, first_index);
  else
    while (ctx.pos < text.length && map.next_cps[index] !== null) {
      const cp = text.codePointAt(ctx.pos)!;
      const next = next_text(map, index, cp);
      if (next === -1) break;
      index = next;
      ctx.pos += cp_width(cp);
    }
  if (from.script_type === 'other')
    return ctx.pos === first_end ? index : shorten_match(ctx, index, start, first_index, first_end);
  if (index === from.dead_consonant_sign_index && !sign_has_base(from, text, start)) index = -1;
  // (a sign written as a dead consonant (Tamil anusvAra ம்) with no syllable to go with, at the
  // start of a word or after a halant: only the consonant is read, the halant next)
  if (index === -1) ctx.pos = first_end;
  return index;
}

/**
 * Whether the character at `index` is not read by itself but starts a longer text that is. The
 * Sinhala ZWJ + al-lakuna `‍්` is a halant, while the ZWJ by itself is a custom script character.
 */
export function only_read_in_longer_text(
  { map, krama_by_text }: ScriptData,
  text: string,
  index: number
): boolean {
  let cp = cp_at(text, index);
  const char = String.fromCodePoint(cp);
  let match_index = map.by_text.get(char) ?? -1;
  const is_read = () => map.has_krama[match_index] && has_output(map.kramas[match_index]);
  if (match_index === -1 || krama_by_text.has(char) || is_read()) return false;
  while (match_index !== -1 && !is_read()) {
    index += cp_width(cp);
    cp = cp_at(text, index);
    match_index = next_text(map, match_index, cp);
  }
  return match_index !== -1;
}
