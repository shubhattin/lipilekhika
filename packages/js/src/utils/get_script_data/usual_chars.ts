import {
  KRAMA_HALANT_IDX,
  LIST_KIND_MATRA,
  LIST_KIND_SVARA,
  LIST_KIND_VYANJANA,
  brahmic_krama_kind,
  type ScriptData
} from './index';
import { DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG, single_code_point } from './char_table';
import { OM_KRAMA_INDEX } from '../../transliteration/helpers';

/**
 * The action table of the usual characters of a script, for the loop of `transliterate.ts` (the
 * same as `usual_chars.rs` of the rust package).
 *
 * Most of a text is characters which are read on their own and written as one krama. Whether that
 * is so for a character depends on its combined lookup, the entry of the map it starts and the
 * character after it: all of it is one number per character here. A character the table can not
 * describe has the `SLOW` bit, the loop then takes the general step.
 */
export type UsualChars = {
  /** By index: an ASCII character is its code, one of the block of the script is `128 +` its place
   * in it, every other one is `NO_INDEX` (`SLOW`) */
  items: Int32Array;
  /** The entry of the map that a character starts, `-1` if none (same indexes) */
  entries: Int16Array;
  /** The item of each entry of the map, for the texts of more than one character */
  entry_items: Int32Array;
  /** The entries that the two characters of the item of an entry lead to */
  next_0: Uint16Array;
  next_1: Uint16Array;
  /** the block (`code >> 7`) of a brahmic script, `-1` if none */
  block_id: number;
};

/** The index of a character without one */
export const NO_INDEX = 256;

/** The index of a character in `items` */
export const index_of = (cp: number, block_id: number): number =>
  cp < 0x80 ? cp : cp >> 7 === block_id ? (cp & 0x7f) | 0x80 : NO_INDEX;

// Packed 32-bit action entry layout (`items` and `entry_items`):
//
//   bits  0..8  : `next_0` index (0..=255) of 1st continuation char in the map, or 0 = none
//   bits  8..16 : `next_1` index (0..=255) of 2nd continuation char in the map, or 0 = none
//   bits 16..24 : target krama index (0..=116) to emit
//   bits 24..30 : flags (see constants below)
//
// Why `0` means "no continuation": ASCII NUL (`0`) is always marked `SLOW`, and the loop in
// `transliterate_usual` breaks if `next === 0`, so a NUL in input never falsely matches an empty
// continuation slot.
export const NEXT_1_SHIFT = 8;
/** The krama that is written */
export const KRAMA_SHIFT = 16;
/** Not a vowel (sign) or halant that goes with a vyanjana before it: that one takes its joiner (the
 * inherent vowel to an `other` script, the halant to a brahmic one) */
export const TAKES_JOINER = 1 << 24;
export const IS_VYANJANA = 1 << 25;
/** A character without an index (`NO_INDEX = 256`) can continue this entry (e.g. a combining mark
 * or out-of-block char).
 *
 * Branchless trick: `NO_INDEX` is `1 << 8` (`256`), so `(next_index << 18) & NEXT_NO_INDEX` is
 * `1 << 26` iff `next_index === NO_INDEX`, and `0` for every indexed char `0..=255`. That lets
 * `transliterate_usual` test `SLOW`, `IS_ASCII_DIGIT`, and `NEXT_NO_INDEX` in a single bitmask. */
export const NEXT_NO_INDEX = 1 << 26;
/** An ASCII digit (kept as it is when the native numerals are off) */
export const IS_ASCII_DIGIT = 1 << 27;
/** Copied as it is, there is no krama */
export const COPY = 1 << 28;
/** From an `other` script: a svara, after a vyanjana it is its mAtrA */
export const IS_VOWEL_KEY = 1 << 29;
/** Everything else, see above */
export const SLOW = 1 << 30;

const build = (script_data: ScriptData): UsualChars => {
  const { map } = script_data;
  // (a character outside the BMP is two units: always the general step)
  const { main_block_id } = map.chars;
  const block_id = main_block_id > 0 && main_block_id < 0x200 ? main_block_id : -1;

  /** The item of a krama and of the entry `entry` of the map it is of (`-1` none) */
  const item_of = (krama: number, entry: number): number => {
    let item = 0;
    if (entry !== -1) {
      const next = map.next_cps[entry] ?? [];
      next.slice(0, 2).forEach((cp, i) => {
        const index = index_of(cp, block_id);
        item |= index === NO_INDEX ? NEXT_NO_INDEX : index << (i * NEXT_1_SHIFT);
      });
      if (
        krama < 0 ||
        map.kinds[entry] !== brahmic_krama_kind(krama) ||
        next.length > 2 ||
        entry === script_data.dead_consonant_sign_index ||
        // ॐ after a vyanjana or inside a word is not read as ॐ
        (krama === OM_KRAMA_INDEX && single_code_point(map.texts[entry]) === -1)
      )
        return item | SLOW;
    }
    const kind = brahmic_krama_kind(krama);
    const is_sign = kind === LIST_KIND_MATRA || krama === KRAMA_HALANT_IDX;
    if (kind === LIST_KIND_VYANJANA) item |= IS_VYANJANA;
    if (script_data.script_type === 'brahmic') {
      if (script_data.krama_texts[krama] === script_data.nuqta) return item | SLOW;
      if (!is_sign) item |= TAKES_JOINER;
    } else {
      if (is_sign) return item | SLOW;
      item |= kind === LIST_KIND_SVARA ? IS_VOWEL_KEY : TAKES_JOINER;
    }
    return item | (krama << KRAMA_SHIFT);
  };

  const entry_items = Int32Array.from(map.kramas, (krama, i) =>
    item_of(krama.length === 1 ? krama[0] : -1, i)
  );
  const items = new Int32Array(NO_INDEX + 1).fill(SLOW);
  const entries = new Int16Array(NO_INDEX + 1).fill(-1);
  // (NUL is always the general step, `0` is no character in an item)
  for (let i = 1; i < (block_id === -1 ? 0x80 : NO_INDEX); i++) {
    const raw = map.chars.get(i < 0x80 ? i : (block_id << 7) | (i & 0x7f));
    if (raw >= SKIP_CHAR_TAG) items[i] = COPY | TAKES_JOINER;
    else if (raw >= DIRECT_KRAMA_FLAG) items[i] = item_of(raw & 0x7fff, -1);
    else items[i] = entry_items[(entries[i] = raw)];
    if (i >= 0x30 && i <= 0x39) items[i] |= IS_ASCII_DIGIT;
  }
  return {
    items,
    entries,
    entry_items,
    next_0: Uint16Array.from(map.next_targets, (targets) => targets?.[0] ?? 0),
    next_1: Uint16Array.from(map.next_targets, (targets) => targets?.[1] ?? 0),
    block_id
  };
};

/** The action table of `script_data` when reading it, built on first use */
export const usual_chars_of = (script_data: ScriptData): UsualChars =>
  (script_data.usual_chars ??= build(script_data));
