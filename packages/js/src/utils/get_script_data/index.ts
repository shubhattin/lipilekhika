import type { script_list_type } from '../../utils/lang_list';
import type { OutputScriptData } from '@lipilekhika/script-data/output_script_data_schema';
import { fetchScriptDataPayload } from '@lipilekhika/script-data-source';
import { CharIndexTable, DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG, single_code_point } from './char_table';

const SCRIPT_DATA_PROMISE_CACHE: Partial<Record<script_list_type, Promise<ScriptData>>> = {};
const SCRIPT_DATA_RESOLVED_CACHE: Partial<Record<script_list_type, ScriptData>> = {};

type _custom_script_chars_arr_type = OutputScriptData['custom_script_chars_arr'][number];

export const LIST_KIND_NONE = 0;
export const LIST_KIND_ANYA = 1;
export const LIST_KIND_VYANJANA = 2;
export const LIST_KIND_MATRA = 3;
export const LIST_KIND_SVARA = 4;

export const KRAMA_FLAG_HALANT = 1;
export const KRAMA_FLAG_NUQTA = 2;

export const KRAMA_KIND_NONE = 0;
export const KRAMA_KIND_HAS_OUTPUT = 1;
export const KRAMA_KIND_PREFIX_ONLY = 2;

export const COMPACT_FLAG_HAS_NEXT = 1;
export const COMPACT_FLAG_HAS_TRANS = 2;
export const COMPACT_NO_OVERFLOW = 0xffff;

export type OverflowTransitions = {
  cps: Int32Array | null;
  targets: Uint16Array | null;
  table: CharIndexTable | null;
};

/**
 * Structure-of-Arrays (SoA) compact trie & metadata table mirroring `text_to_krama_map`
 * / `typing_text_to_krama_map`. Stores 2 inline transitions (covering >99.9% of checks)
 * plus an overflow table in contiguous TypedArrays for fast, zero-allocation walks.
 */
export type CompactTrie = {
  t0_cp: Int32Array;
  t1_cp: Int32Array;
  t0_target: Uint16Array;
  t1_target: Uint16Array;
  overflow_idx: Uint16Array;
  overflow: OverflowTransitions[];
  single_krama: Int16Array;
  fallback_list_ref: Int16Array;
  fallback_krama_idx: Int16Array;
  custom_back_ref: Int16Array;
  krama_kind: Uint8Array;
  flags: Uint8Array;
  texts: string[];
  kramas: (number[] | null)[];
};

/** This is an addition to the `OutputScriptData` type to add a Map based lookup for some structures
 *
 * The Map can be used for faster lookup than lower bound binary search.
 *
 * O(1) lookup time instead of O(log n) for lower bound binary search. It has resulted in practical performance improvements
 *
 * Single code point keys additionally get a dense `CharIndexTable` (lookup by code point,
 * no string creation or hashing), see `char_table.ts`.
 */
export type ScriptData = OutputScriptData & {
  // Script Id based map key
  /** `key` - krama_text, `value` - index (in array) */
  map_krama_text_arr: Map<string, number>;
  /** single code point keys of `krama_text_arr` -> index (first index wins) */
  char_krama_text_arr: CharIndexTable;
  /** `key` - text, `value` - index in `text_to_krama_map` */
  map_text_to_krama_map: Map<string, number>;
  /** single code point keys of `text_to_krama_map` -> index */
  char_text_to_krama_map: CharIndexTable;
  /** `key` - text, `value` - index in `typing_text_to_krama_map` */
  map_typing_text_to_krama_map: Map<string, number>;
  /** single code point keys of `typing_text_to_krama_map` -> index */
  char_typing_text_to_krama_map: CharIndexTable;
  /** Code points of the `next` list of each `text_to_krama_map` entry (same index), `null` if empty.
   *
   * `next` entries are always single characters, so membership checks can compare numbers. */
  next_cps_text_to_krama_map: (number[] | null)[];
  /** Same as `next_cps_text_to_krama_map` but for `typing_text_to_krama_map` */
  next_cps_typing_text_to_krama_map: (number[] | null)[];
  map_custom_script_chars_arr: Map<
    string,
    [_custom_script_chars_arr_type[1], _custom_script_chars_arr_type[2]]
  >;
  /** Index in `text_to_krama_map` of a sign written as a consonant + halant (the Tamil anusvAra
   * ம்), `-1` if the script has none. Where the sign cannot be it is that consonant + halant. */
  dead_consonant_sign_index: number;
  /** Flat krama text strings (avoids tuple indirection) */
  krama_texts: string[];
  /** Flat per-krama ListKind tags (`LIST_KIND_*`) */
  krama_kinds: Uint8Array;
  /** Flat per-krama flags (`KRAMA_FLAG_HALANT | KRAMA_FLAG_NUQTA`) */
  krama_flags: Uint8Array;
  /** Flat per-krama linked matra krama index for svaras (`-1` otherwise) */
  krama_matra_idx: Int16Array;
  /** Flat per-list ListKind tags */
  list_kinds: Uint8Array;
  /** Flat per-list linked matra krama index for svaras (`-1` otherwise) */
  list_matra_idx: Int16Array;
  /** Combined single-code-point lookup for non-typing transliteration */
  combined_char_table: CharIndexTable;
  /** Combined single-code-point lookup for typing mode (`Normal -> self`), lazily initialized */
  typing_combined_char_table: CharIndexTable | null;
  /** Compact SoA trie for `text_to_krama_map` */
  compact_map: CompactTrie;
  /** Compact SoA trie for `typing_text_to_krama_map` */
  compact_typing_map: CompactTrie;
};

const list_kind_of = (t: string | undefined): number => {
  switch (t) {
    case 'anya':
      return LIST_KIND_ANYA;
    case 'vyanjana':
      return LIST_KIND_VYANJANA;
    case 'mAtrA':
      return LIST_KIND_MATRA;
    case 'svara':
      return LIST_KIND_SVARA;
    default:
      return LIST_KIND_NONE;
  }
};

const ALWAYS_SKIP_CPS = [
  0x20, // ' '
  0x0a, // '\n'
  0x0d, // '\r'
  0x09, // '\t'
  0x2c, // ','
  0x21, // '!'
  0x40, // '@'
  0x3f, // '?'
  0x25 // '%'
];

const build_combined_char_table = (
  map_keys: readonly string[],
  krama_keys: readonly string[]
): CharIndexTable => {
  const entries: [number, number][] = [];
  for (let i = 0; i < ALWAYS_SKIP_CPS.length; i++) {
    entries.push([ALWAYS_SKIP_CPS[i], SKIP_CHAR_TAG]);
  }
  for (let i = 0; i < map_keys.length; i++) {
    const cp = single_code_point(map_keys[i]);
    if (cp !== -1) entries.push([cp, i]);
  }
  for (let i = 0; i < krama_keys.length; i++) {
    const cp = single_code_point(krama_keys[i]);
    if (cp !== -1) entries.push([cp, i | DIRECT_KRAMA_FLAG]);
  }
  // '~' is a skip char unless already present in map_keys or krama_keys (first entry wins)
  entries.push([0x7e, SKIP_CHAR_TAG]);
  return new CharIndexTable(entries);
};

const make_overflow_transitions = (cps: number[], targets: number[]): OverflowTransitions => {
  if (cps.length <= 4) {
    return {
      cps: Int32Array.from(cps),
      targets: Uint16Array.from(targets),
      table: null
    };
  }
  const entries: [number, number][] = [];
  for (let i = 0; i < cps.length; i++) {
    entries.push([cps[i], targets[i]]);
  }
  return {
    cps: null,
    targets: null,
    table: new CharIndexTable(entries)
  };
};

type RawMapEntry = readonly [
  string,
  {
    next?: string[] | null;
    krama?: number[] | null;
    fallback_list_ref?: number | null;
    custom_back_ref?: number | null;
  }
];

const build_compact_trie = (
  entries: readonly RawMapEntry[],
  lookup: Map<string, number>,
  next_cps_list: (number[] | null)[],
  krama_lookup: Map<string, number> | null
): CompactTrie => {
  const n = entries.length;
  const t0_cp = new Int32Array(n).fill(-1);
  const t1_cp = new Int32Array(n).fill(-1);
  const t0_target = new Uint16Array(n);
  const t1_target = new Uint16Array(n);
  const overflow_idx = new Uint16Array(n).fill(COMPACT_NO_OVERFLOW);
  const overflow: OverflowTransitions[] = [];
  const single_krama = new Int16Array(n).fill(-1);
  const fallback_list_ref = new Int16Array(n).fill(-1);
  const fallback_krama_idx = new Int16Array(n).fill(-1);
  const custom_back_ref = new Int16Array(n).fill(-1);
  const krama_kind = new Uint8Array(n);
  const flags = new Uint8Array(n);
  const texts: string[] = Array.from({ length: n });
  const kramas: (number[] | null)[] = Array.from({ length: n });

  for (let i = 0; i < n; i++) {
    const [text, val] = entries[i];
    texts[i] = text;
    const krama = val.krama ?? null;
    kramas[i] = krama;

    let kind = KRAMA_KIND_NONE;
    if (krama !== null && krama.length > 0) {
      if (krama.length === 1 && krama[0] >= 0) {
        kind = KRAMA_KIND_HAS_OUTPUT;
        single_krama[i] = krama[0];
      } else {
        let has_out = false;
        let has_neg = false;
        for (let j = 0; j < krama.length; j++) {
          if (krama[j] !== -1) has_out = true;
          else has_neg = true;
        }
        if (has_out) kind = KRAMA_KIND_HAS_OUTPUT;
        else if (has_neg) kind = KRAMA_KIND_PREFIX_ONLY;
      }
    }
    krama_kind[i] = kind;

    if (val.fallback_list_ref !== undefined && val.fallback_list_ref !== null) {
      fallback_list_ref[i] = val.fallback_list_ref;
    }
    if (val.custom_back_ref !== undefined && val.custom_back_ref !== null) {
      custom_back_ref[i] = val.custom_back_ref;
    }
    if (kind === KRAMA_KIND_NONE && krama_lookup !== null) {
      const idx = krama_lookup.get(text);
      if (idx !== undefined) fallback_krama_idx[i] = idx;
    }

    const next_cps = next_cps_list[i];
    let f = val.next && val.next.length > 0 ? COMPACT_FLAG_HAS_NEXT : 0;
    if (next_cps !== null) {
      const t_cps: number[] = [];
      const t_targets: number[] = [];
      for (let j = 0; j < next_cps.length; j++) {
        const cp = next_cps[j];
        const next_idx = lookup.get(text + String.fromCodePoint(cp));
        if (next_idx !== undefined) {
          t_cps.push(cp);
          t_targets.push(next_idx);
        }
      }
      if (t_cps.length >= 1) {
        f |= COMPACT_FLAG_HAS_TRANS;
        t0_cp[i] = t_cps[0];
        t0_target[i] = t_targets[0];
      }
      if (t_cps.length >= 2) {
        t1_cp[i] = t_cps[1];
        t1_target[i] = t_targets[1];
      }
      if (t_cps.length > 2) {
        overflow_idx[i] = overflow.length;
        overflow.push(make_overflow_transitions(t_cps.slice(2), t_targets.slice(2)));
      }
    }
    flags[i] = f;
  }

  return {
    t0_cp,
    t1_cp,
    t0_target,
    t1_target,
    overflow_idx,
    overflow,
    single_krama,
    fallback_list_ref,
    fallback_krama_idx,
    custom_back_ref,
    krama_kind,
    flags,
    texts,
    kramas
  };
};

/**
 * Lazily finishes typing-mode lookups on `to_script_data` that depend on `Normal`'s krama table.
 * Runs at most once per target script.
 */
export const ensureTypingLookups = (
  to_script_data: ScriptData,
  normal_script_data: ScriptData
): CharIndexTable => {
  if (to_script_data.typing_combined_char_table !== null) {
    return to_script_data.typing_combined_char_table;
  }
  const typing_trie = to_script_data.compact_typing_map;
  const table = build_combined_char_table(typing_trie.texts, normal_script_data.krama_texts);
  const krama_lookup = normal_script_data.map_krama_text_arr;
  const kinds = typing_trie.krama_kind;
  const fb = typing_trie.fallback_krama_idx;
  const texts = typing_trie.texts;
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] === KRAMA_KIND_NONE) {
      const idx = krama_lookup.get(texts[i]);
      if (idx !== undefined) fb[i] = idx;
    }
  }
  to_script_data.typing_combined_char_table = table;
  return table;
};

const dead_consonant_sign_index = (script_data: OutputScriptData): number => {
  if (script_data.script_type !== 'brahmic') return -1;
  const halant = script_data.halant;
  const type_of = (krama_index: number) =>
    script_data.list[script_data.krama_text_arr[krama_index]?.[1] ?? -1]?.type;
  return script_data.text_to_krama_map.findIndex(([text, { krama }]) => {
    if (!krama || krama.length !== 1 || type_of(krama[0]) === 'vyanjana') return false;
    if (!text.endsWith(halant)) return false;
    const consonant = text.slice(0, -halant.length);
    return (
      single_code_point(consonant) !== -1 &&
      type_of(script_data.krama_text_arr.findIndex(([t]) => t === consonant)) === 'vyanjana'
    );
  });
};

/** first index wins (to not repeat the same key and match lower bound binary search behaviour) */
const make_index_map = (keys: readonly string[]) => {
  const map = new Map<string, number>();
  for (let i = 0; i < keys.length; i++) {
    if (!map.has(keys[i])) map.set(keys[i], i);
  }
  return map;
};

const make_next_cps = (map: readonly (readonly [string, { next?: string[] | null }])[]) =>
  map.map(([, value]) => {
    const next = value.next;
    if (!next || next.length === 0) return null;
    const cps: number[] = [];
    for (const n of next) {
      const cp = single_code_point(n);
      if (cp !== -1) cps.push(cp);
    }
    return cps.length > 0 ? cps : null;
  });

const get_runtime_script_data = async (
  script_name: script_list_type,
  script_data_: Promise<OutputScriptData>
): Promise<ScriptData> => {
  const script_data = await script_data_;
  const krama_keys = script_data.krama_text_arr.map((v) => v[0]);
  const text_to_krama_keys = script_data.text_to_krama_map.map((v) => v[0]);
  const typing_text_to_krama_keys = script_data.typing_text_to_krama_map.map((v) => v[0]);

  const map_krama_text_arr = make_index_map(krama_keys);
  const map_text_to_krama_map = make_index_map(text_to_krama_keys);
  const map_typing_text_to_krama_map = make_index_map(typing_text_to_krama_keys);
  const next_cps_text_to_krama_map = make_next_cps(script_data.text_to_krama_map);
  const next_cps_typing_text_to_krama_map = make_next_cps(script_data.typing_text_to_krama_map);

  // Flat list and krama metadata tables
  const list_len = script_data.list.length;
  const list_kinds = new Uint8Array(list_len);
  const list_matra_idx = new Int16Array(list_len).fill(-1);
  for (let i = 0; i < list_len; i++) {
    const item = script_data.list[i];
    const k = list_kind_of(item.type);
    list_kinds[i] = k;
    if (k === LIST_KIND_SVARA && 'mAtrA_krama_ref' in item && item.mAtrA_krama_ref?.length) {
      list_matra_idx[i] = item.mAtrA_krama_ref[0];
    }
  }

  const krama_len = script_data.krama_text_arr.length;
  const krama_kinds = new Uint8Array(krama_len);
  const krama_flags = new Uint8Array(krama_len);
  const krama_matra_idx = new Int16Array(krama_len).fill(-1);
  const is_brahmic = script_data.script_type === 'brahmic';
  const halant = is_brahmic ? script_data.halant : null;
  const nuqta = is_brahmic ? (script_data.nuqta ?? null) : null;
  for (let i = 0; i < krama_len; i++) {
    const [text, ref] = script_data.krama_text_arr[i];
    if (ref !== null && ref >= 0 && ref < list_len) {
      krama_kinds[i] = list_kinds[ref];
      krama_matra_idx[i] = list_matra_idx[ref];
    }
    let kf = 0;
    if (halant !== null && text === halant) kf |= KRAMA_FLAG_HALANT;
    if (nuqta !== null && text === nuqta) kf |= KRAMA_FLAG_NUQTA;
    krama_flags[i] = kf;
  }

  const resolved: ScriptData = {
    ...script_data,
    map_krama_text_arr,
    char_krama_text_arr: CharIndexTable.from_keys(krama_keys),
    map_text_to_krama_map,
    char_text_to_krama_map: CharIndexTable.from_keys(text_to_krama_keys),
    map_typing_text_to_krama_map,
    char_typing_text_to_krama_map: CharIndexTable.from_keys(typing_text_to_krama_keys),
    next_cps_text_to_krama_map,
    next_cps_typing_text_to_krama_map,
    map_custom_script_chars_arr: new Map(
      script_data.custom_script_chars_arr.map((v) => [v[0], [v[1], v[2]]])
    ),
    dead_consonant_sign_index: dead_consonant_sign_index(script_data),
    krama_texts: krama_keys,
    krama_kinds,
    krama_flags,
    krama_matra_idx,
    list_kinds,
    list_matra_idx,
    combined_char_table: build_combined_char_table(text_to_krama_keys, krama_keys),
    typing_combined_char_table: null,
    compact_map: build_compact_trie(
      script_data.text_to_krama_map,
      map_text_to_krama_map,
      next_cps_text_to_krama_map,
      map_krama_text_arr
    ),
    compact_typing_map: build_compact_trie(
      script_data.typing_text_to_krama_map,
      map_typing_text_to_krama_map,
      next_cps_typing_text_to_krama_map,
      null
    )
  };
  SCRIPT_DATA_RESOLVED_CACHE[script_name] = resolved;
  return resolved;
};

/**
 * Synchronously returns already-loaded script data, or `undefined` if not yet resolved.
 */
export const getScriptDataSync = (script_name: script_list_type): ScriptData | undefined =>
  SCRIPT_DATA_RESOLVED_CACHE[script_name];

/**
 * Gets the script data for a given script name
 * @param script_name - The name of the script to get the data for
 * @returns The script data
 */
export const getScriptData = async (script_name: script_list_type): Promise<ScriptData> => {
  const cached = SCRIPT_DATA_RESOLVED_CACHE[script_name];
  if (cached !== undefined) return cached;
  if (!SCRIPT_DATA_PROMISE_CACHE[script_name]) {
    SCRIPT_DATA_PROMISE_CACHE[script_name] = get_runtime_script_data(
      script_name,
      fetchScriptDataPayload(script_name)
    ).catch((error) => {
      delete SCRIPT_DATA_PROMISE_CACHE[script_name];
      delete SCRIPT_DATA_RESOLVED_CACHE[script_name];
      throw error;
    });
  }
  return SCRIPT_DATA_PROMISE_CACHE[script_name]!;
};
