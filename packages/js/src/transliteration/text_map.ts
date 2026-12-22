/**
 * Reading a `TextMap`: the longest text at a position, and the few cases where that is not the
 * text to read. The scan does not back out of a longer text, so these are handled by name.
 */
import {
  LIST_KIND_MATRA,
  LIST_KIND_SVARA,
  LIST_KIND_VYANJANA,
  type ScriptData,
  type TextMap
} from '../utils/get_script_data';
import { prev_index } from '../utils/get_script_data/char_table';
import { cp_at, find_krama, is_vedic_svara, krama_kind } from './helpers';

type Krama = readonly number[] | null | undefined;

/** The text is read as some krama, it is not only the start of longer texts (`c` of `ch`) */
export const has_output = (krama: Krama): krama is readonly number[] =>
  !!krama && (krama.length > 1 || krama[0] !== -1);

/** Like `has_output`, and no part of it is only the start of a longer text */
export const is_fully_read = (krama: Krama): krama is readonly number[] =>
  !!krama && !krama.includes(-1);

/** The text that `cp` continues the text `index` of the map to, `-1` if none */
export function next_text(map: TextMap, index: number, cp: number): number {
  const next = map.next_cps[index]?.indexOf(cp) ?? -1;
  return next === -1 ? -1 : map.next_targets[index]![next];
}

/**
 * Whether the text before `index` is a syllable that a sign written as a dead consonant (the
 * Tamil anusvAra ம், see `dead_consonant_sign_index`) can go with: a vyanjana (with its inherent
 * vowel), a svara or a mAtrA, looking past Vedic svaras. Else (the start of a word, after a
 * halant, a digit or a sign) it is the consonant + halant (ஸாத்ம்ய -> सात्म्य, not सात்ंय).
 */
export function sign_has_base(script_data: ScriptData, text: string, index: number): boolean {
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
export function split_before_mark(map: TextMap, text: string, start: number, end: number): number {
  const last = prev_index(text, end);
  const head = map.by_text.get(text.substring(start, last)) ?? -1;
  return is_fully_read(map.kramas[head]) && map.by_text.has(text.substring(last, end + 1))
    ? head
    : -1;
}

/**
 * ॐ inside a word (after a letter) is read as the letters of its text, the longest part of it
 * which is read: IAST logoṃ is लोगों, SLP1 jAUM जाऊं (to a brahmic script the same is done
 * after a vyanjana)
 *
 * @param index the text of ॐ in the map
 * @returns the one of that part
 */
export function split_om(map: TextMap, index: number): number {
  const om = map.texts[index];
  for (let end = prev_index(om, om.length); end > 0; end = prev_index(om, end)) {
    const part = map.by_text.get(om.substring(0, end)) ?? -1;
    if (is_fully_read(map.kramas[part])) return part;
  }
  return index;
}
