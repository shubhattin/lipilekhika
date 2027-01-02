import type { script_list_type } from './lang_list';

/**
 * Numeric tag for character kinds in Brahmic scripts (matches Rust/Go `ListKind`):
 * - `1`: `anya`
 * - `2`: `vyanjana`
 * - `3`: `mAtrA`
 * - `4`: `svara`
 */
export type ListKind = 1 | 2 | 3 | 4;

/**
 * Compact krama entry:
 * - bare `string`: text with no list kind (`none` / `anya`)
 * - `[text, kind]`: text with a `ListKind` (`1` anya, `2` vyanjana, `3` mAtrA, `4` svara without matra)
 * - `[text, 4, matra_krama_idx]`: `svara` with its linked mAtrA krama index
 */
export type KramaTextEntry =
  | string
  | [text: string, kind: ListKind]
  | [text: string, kind: 4, matra_krama_idx: number];

/**
 * Compact map entry tuple for `text_to_krama_map`:
 * `[text, krama?, next?, fallback_kind?]`
 * - `krama`: single krama index (`number`), multi-krama list (`number[]`), or `null`/omitted
 * - `next`: concatenated single-codepoint continuation characters (e.g. `"hS"`), or `null`/omitted
 * - `fallback_kind`: `ListKind` override (`1..4`) when different from the first krama's kind
 */
export type TextToKramaMapEntry = [
  text: string,
  krama?: number | number[] | null,
  next?: string | null,
  fallback_kind?: ListKind | null
];

/**
 * Compact map entry tuple for `typing_text_to_krama_map`:
 * `[text, krama?, next?, fallback_kind?, custom_back_ref?]`
 */
export type TypingTextToKramaMapEntry = [
  text: string,
  krama?: number | number[] | null,
  next?: string | null,
  fallback_kind?: ListKind | null,
  custom_back_ref?: number | null
];

/** Shared typing map payload (`typing_maps/<ref>.json`). */
export type TypingMapData = TypingTextToKramaMapEntry[];

/**
 * Compact custom script character entry:
 * `[specific_text, typing_map_back_ref, kind?]`
 */
export type CustomScriptCharEntry =
  | [text: string, back_ref: number | null]
  | [text: string, back_ref: number | null, kind: ListKind];

export type CommonOutputScriptData = {
  script_name: script_list_type;
  script_id: number;
  krama_text_arr: KramaTextEntry[];
  text_to_krama_map: TextToKramaMapEntry[];
  /**
   * Shared typing map ID (referencing `typing_maps/<id>.json`), omitted when empty (e.g. `Normal`).
   */
  typing_map_ref?: string;
  custom_script_chars_arr: CustomScriptCharEntry[];
};

export type OutputBrahmicScriptData = CommonOutputScriptData & {
  script_type: 'brahmic';
  halant: string;
  nuqta?: string | null;
  schwa_property: boolean;
};

export type OutputOtherScriptData = CommonOutputScriptData & {
  script_type: 'other';
  schwa_character: string;
};

export type OutputScriptData = OutputBrahmicScriptData | OutputOtherScriptData;
