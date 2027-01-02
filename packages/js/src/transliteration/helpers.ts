import {
  LIST_KIND_MATRA,
  LIST_KIND_NONE,
  LIST_KIND_VYANJANA,
  type ScriptData,
  type TextMap
} from '../utils/get_script_data';
import type { script_list_type } from '../utils/lang_list';

/** The index of the krama with this text, `-1` if none */
export const find_krama = (script_data: ScriptData, text: string): number =>
  script_data.krama_by_text.get(text) ?? -1;

/** The index of the krama with the single code point `cp`, `-1` if none */
export const krama_of_cp = (script_data: ScriptData, cp: number): number =>
  cp < 0 ? -1 : find_krama(script_data, String.fromCodePoint(cp));

/** The text of a krama, `''` if there is none (`-1`) */
export const krama_text = (script_data: ScriptData, krama_index: number): string =>
  script_data.krama_texts[krama_index] ?? '';

/** The `LIST_KIND_*` of a krama, `LIST_KIND_NONE` (0) if there is none (`-1`) */
export const krama_kind = (script_data: ScriptData, krama_index: number): number =>
  script_data.krama_kinds[krama_index] ?? LIST_KIND_NONE;

/** The text that `cp` continues the text `index` of the map to, `-1` if none */
export function next_text(map: TextMap, index: number, cp: number): number {
  const next = map.next_cps[index]?.indexOf(cp) ?? -1;
  return next === -1 ? -1 : map.next_targets[index]![next];
}

/** Whether the character is a mAtrA (vowel sign) of the script */
export const is_matra_cp = (script_data: ScriptData, cp: number): boolean =>
  krama_kind(script_data, krama_of_cp(script_data, cp)) === LIST_KIND_MATRA;

/** The code point at the UTF-16 `index`, `-1` if out of range */
export const cp_at = (text: string, index: number): number => text.codePointAt(index) ?? -1;

/** UTF-16 code units taken by the code point */
export const cp_width = (cp: number): number => (cp > 0xffff ? 2 : 1);

// Packed 32-bit history of the last (at most 3) items read, matching Rust and Go:
//   byte 3 (bits 24..31): count (0..=3) — typing clears external context when this is 0
//   byte 2 (bits 16..23): 3rd-most-recent item
//   byte 1 (bits  8..15): 2nd-most-recent item
//   byte 0 (bits  0.. 7): most-recent item
// Each item byte encodes `LIST_KIND_*` in bits 0..3 (`KIND_MASK`) and `NUQTA_BIT` in bit 4.
export const KIND_MASK = 0x0f;
const NUQTA_BIT = 0x10;
const COUNT_SHIFT = 24;
const MAX_PREV_ITEMS = 3;

export const prev_count = (items: number): number => items >>> COUNT_SHIFT;

export const push_item = (items: number, kind: number, is_nuqta: boolean): number => {
  const count = items >>> COUNT_SHIFT;
  return (
    ((count < MAX_PREV_ITEMS ? count + 1 : MAX_PREV_ITEMS) << COUNT_SHIFT) |
    ((items << 8) & 0x00ffffff) |
    kind |
    (is_nuqta ? NUQTA_BIT : 0)
  );
};

/**
 * The last item is a vyanjana, or a vyanjana followed by a nuqta (e.g. क़ = क + ़).
 * Contrast with `(items & KIND_MASK) === LIST_KIND_VYANJANA`: a mAtrA attaches immediately after a
 * bare vyanjana, whereas an inherent vowel (`Brahmic -> Other`) or delayed halant
 * (`include_inherent_vowel`) still applies after `vyanjana + nuqta`.
 */
export const ends_with_vyanjana = (items: number): boolean =>
  (items & KIND_MASK) === LIST_KIND_VYANJANA ||
  (items & ((KIND_MASK << 8) | NUQTA_BIT)) === ((LIST_KIND_VYANJANA << 8) | NUQTA_BIT);

/** The last items are a vyanjana (+ nuqta) + mAtrA: the syllable is complete */
export const ends_with_vyanjana_matra = (items: number): boolean =>
  (items & KIND_MASK) === LIST_KIND_MATRA && ends_with_vyanjana(items >> 8);

/** The superscript numbers of Tamil-Extended ² ³ ⁴ */
export const is_superscript = (cp: number): boolean => cp === 0xb2 || cp === 0xb3 || cp === 0x2074;

/** The Vedic svaras ॒ ॑ ᳚ ᳛ */
export const is_vedic_svara = (cp: number): boolean =>
  cp === 0x952 || cp === 0x951 || cp === 0x1cda || cp === 0x1cdb;

/**
 * What a key is typed as, by the script typed in:
 *
 * - The keys of the Vedic svaras in Tamil-Extended, as the texts of Normal
 * - `x` -> `kSh` (क्ष) is a key in the typing data of each script, so that its `k` does not join
 *   the key before it. Normal has no typing data.
 */
export const TYPING_ALIASES: { [script in script_list_type]?: Record<string, string> } = {
  Normal: { x: 'kSh' },
  'Tamil-Extended': { _: '↓', "'": '↑' }
};

/** ZERO WIDTH JOINER: asks for a conjunct / half form, eg. क्‍ष (shown as the half क्) */
export const ZWJ = '\u200d';
/** ZERO WIDTH NON-JOINER: asks for no conjunct, eg. क्‌ष (shown with the visible halant) */
export const ZWNJ = '\u200c';

/** A Combining Diacritical Mark (U+0300 - U+036F), the marks of decomposed Latin letters (ā as
 * a + U+0304, ḥ as h + U+0323) */
export const is_latin_combining_mark = (cp: number): boolean => cp >= 0x300 && cp <= 0x36f;

const ALPHABETIC_REGEX = /\p{Alphabetic}/u;
/** A code point of a word: a letter (Unicode `Alphabetic`) or a Latin combining mark */
export const is_word_cp = (cp: number): boolean =>
  is_latin_combining_mark(cp) || (cp !== -1 && ALPHABETIC_REGEX.test(String.fromCodePoint(cp)));

/** The krama index of ॐ (`AUM`, the first krama key) */
export const OM_KRAMA_INDEX = 0;

/** The standard romanization schemes */
const STANDARD_SCHEMES: readonly string[] = ['SLP1', 'Harvard-Kyoto', 'ITRANS', 'IAST'];

/**
 * Between two romanizations, one of them a standard scheme, ॐ is read only at the start of a word
 * (there is no vyanjana context to tell `logoṃ` लोगों from ॐ). Normal and Romanized are kept as
 * they were.
 */
export const is_om_only_at_word_start = (from: ScriptData, to: ScriptData): boolean =>
  from.script_type === 'other' &&
  to.script_type === 'other' &&
  (STANDARD_SCHEMES.includes(from.script_name) || STANDARD_SCHEMES.includes(to.script_name));
