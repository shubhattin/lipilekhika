import {
  COMPACT_NO_OVERFLOW,
  KRAMA_FLAG_HALANT,
  KRAMA_FLAG_NUQTA,
  LIST_KIND_MATRA,
  LIST_KIND_NONE,
  LIST_KIND_VYANJANA,
  type ScriptData
} from './index';
import { DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG, single_code_point } from './char_table';
import { OM_KRAMA_INDEX } from '../../transliteration/helpers';

/**
 * The action table of the usual characters of a script, for the loops of `fast_paths.ts` (the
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
  /** the block (`code >> 7`) of a brahmic script, `-1` if none */
  block_id: number;
};

/** The index of a character without one */
export const NO_INDEX = 256;

// Bits 0..8 and 8..16 of an item: the indexes of two characters that continue it (a longer text of
// the map), `0` none. (`0` is the index of NUL: after it a text just takes the general step.)
export const NEXT_1_SHIFT = 8;
/** The krama that is written */
export const KRAMA_SHIFT = 16;
/** Not a mAtrA or halant: a vyanjana before it keeps its inherent vowel */
export const ENDS_SYLLABLE = 1 << 24;
export const IS_VYANJANA = 1 << 25;
/** A character without an index can continue this one. The bit is `NO_INDEX << 18`. */
export const NEXT_NO_INDEX = 1 << 26;
/** An ASCII digit (kept as it is when the native numerals are off) */
export const IS_ASCII_DIGIT = 1 << 27;
/** Copied as it is, there is no krama */
export const COPY = 1 << 28;
/** Everything else, see above */
export const SLOW = 1 << 29;

const build = (script_data: ScriptData): UsualChars => {
  const table = script_data.combined_char_table;
  const trie = script_data.compact_map;
  // (a character outside the BMP is two units: always the general step)
  const block_id =
    script_data.script_type === 'brahmic' && table.primary_block_id < 0x200
      ? table.primary_block_id
      : -1;
  const index_of = (cp: number) =>
    cp < 0x80 ? cp : cp >> 7 === block_id ? (cp & 0x7f) | 0x80 : NO_INDEX;

  /** The item of a krama and of the entry `entry` of the map it is of (`-1` none) */
  const item_of = (krama: number, entry: number): number => {
    let item = 0;
    if (entry !== -1) {
      const next_0 = trie.t0_cp[entry];
      const next_1 = trie.t1_cp[entry];
      if (next_0 !== -1) item |= index_of(next_0) === NO_INDEX ? NEXT_NO_INDEX : index_of(next_0);
      if (next_1 !== -1)
        item |= index_of(next_1) === NO_INDEX ? NEXT_NO_INDEX : index_of(next_1) << NEXT_1_SHIFT;
      if (
        krama < 0 ||
        trie.fallback_kind[entry] !== LIST_KIND_NONE ||
        trie.overflow_idx[entry] !== COMPACT_NO_OVERFLOW ||
        entry === script_data.dead_consonant_sign_index ||
        // ॐ after a vyanjana or inside a word is not read as ॐ
        (krama === OM_KRAMA_INDEX && single_code_point(trie.texts[entry]) === -1)
      )
        return item | SLOW;
    }
    const flags = script_data.krama_flags[krama];
    const kind = script_data.krama_kinds[krama];
    if ((flags & KRAMA_FLAG_NUQTA) !== 0) return item | SLOW;
    if (kind !== LIST_KIND_MATRA && (flags & KRAMA_FLAG_HALANT) === 0) item |= ENDS_SYLLABLE;
    if (kind === LIST_KIND_VYANJANA) item |= IS_VYANJANA;
    return item | (krama << KRAMA_SHIFT);
  };

  const entry_items = Int32Array.from(trie.texts, (_, i) =>
    item_of(trie.single_krama[i] >= 0 ? trie.single_krama[i] : trie.fallback_krama_idx[i], i)
  );
  const items = new Int32Array(NO_INDEX + 1).fill(SLOW);
  const entries = new Int16Array(NO_INDEX + 1).fill(-1);
  for (let i = 0; i < (block_id === -1 ? 0x80 : NO_INDEX); i++) {
    const raw = table.getRaw(i < 0x80 ? i : (block_id << 7) | (i & 0x7f));
    if (raw >= SKIP_CHAR_TAG) items[i] = COPY | ENDS_SYLLABLE;
    else if (raw >= DIRECT_KRAMA_FLAG) items[i] = item_of(raw & 0x7fff, -1);
    else items[i] = entry_items[(entries[i] = raw)];
    if (i >= 0x30 && i <= 0x39) items[i] |= IS_ASCII_DIGIT;
  }
  return { items, entries, entry_items, block_id };
};

/** The action table of `script_data` when reading it, built on first use */
export const usual_chars_of = (script_data: ScriptData): UsualChars =>
  (script_data.usual_chars ??= build(script_data));
