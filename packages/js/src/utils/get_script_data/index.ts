import type { script_list_type } from '../../utils/lang_list';
import type {
  CustomScriptCharEntry,
  KramaTextEntry,
  ListKind,
  OutputScriptData,
  TextToKramaMapEntry,
  TypingMapData,
  TypingTextToKramaMapEntry
} from '@lipilekhika/script-data/output_script_data_schema';
import { fetchScriptDataPayload, fetchTypingMapPayload } from '@lipilekhika/script-data-source';
import { CharIndexTable, DIRECT_KRAMA_FLAG, SKIP_CHAR_TAG, single_code_point } from './char_table';

const SCRIPT_DATA_PROMISE_CACHE: Partial<Record<script_list_type, Promise<ScriptData>>> = {};
const SCRIPT_DATA_RESOLVED_CACHE: Partial<Record<script_list_type, ScriptData>> = {};

type TypingMapRuntime = {
  typing_text_to_krama_map: TypingMapData;
  map_typing_text_to_krama_map: Map<string, number>;
  char_typing_text_to_krama_map: CharIndexTable;
  next_cps_typing_text_to_krama_map: (number[] | null)[];
  compact_typing_map: CompactTrie;
  typing_combined_char_table: CharIndexTable | null;
};

const TYPING_MAP_PROMISE_CACHE = new Map<string, Promise<TypingMapRuntime>>();
const TYPING_MAP_RESOLVED_CACHE = new Map<string, TypingMapRuntime>();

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
  fallback_kind: Uint8Array;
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
  /** Whether the shared typing map (if any) has been loaded and attached to this script */
  typing_loaded: boolean;
  /** Shared typing map runtime (lazily loaded when typing / preserve-specific-chars is used) */
  typing_runtime: TypingMapRuntime | null;
  /** Resolved typing map entries (empty until `ensureTypingMapLoaded` resolves, or for `Normal`) */
  typing_text_to_krama_map: TypingMapData;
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
  /** `key` - custom char text, `value` - `[back_ref, kind]` */
  map_custom_script_chars_arr: Map<string, [number | null, ListKind | undefined]>;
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
  /** Combined single-code-point lookup for non-typing transliteration */
  combined_char_table: CharIndexTable;
  /** Combined single-code-point lookup for typing mode (`Normal -> self`), lazily initialized */
  typing_combined_char_table: CharIndexTable | null;
  /** Compact SoA trie for `text_to_krama_map` */
  compact_map: CompactTrie;
  /** Compact SoA trie for `typing_text_to_krama_map` */
  compact_typing_map: CompactTrie;
};

export const kramaEntryText = (entry: KramaTextEntry): string =>
  typeof entry === 'string' ? entry : entry[0];

const kramaEntryKind = (entry: KramaTextEntry): number =>
  typeof entry === 'string' ? LIST_KIND_NONE : entry[1];

const kramaEntryMatraIdx = (entry: KramaTextEntry): number =>
  typeof entry === 'string' ? -1 : (entry[2] ?? -1);

const expandKrama = (v: number | number[] | null | undefined): number[] | null => {
  if (v === null || v === undefined) return null;
  return typeof v === 'number' ? [v] : v;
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

type RawMapEntry = TextToKramaMapEntry | TypingTextToKramaMapEntry;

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
  const fallback_kind = new Uint8Array(n);
  const fallback_krama_idx = new Int16Array(n).fill(-1);
  const custom_back_ref = new Int16Array(n).fill(-1);
  const krama_kind = new Uint8Array(n);
  const flags = new Uint8Array(n);
  const texts: string[] = Array.from({ length: n });
  const kramas: (number[] | null)[] = Array.from({ length: n });

  for (let i = 0; i < n; i++) {
    const entry = entries[i];
    const text = entry[0];
    texts[i] = text;
    const raw_krama = entry[1];
    const krama = expandKrama(raw_krama);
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

    const fb = entry[3];
    if (fb !== undefined && fb !== null) {
      fallback_kind[i] = fb;
    }
    if (entry.length > 4) {
      const cbr = entry[4];
      if (cbr !== undefined && cbr !== null) {
        custom_back_ref[i] = cbr;
      }
    }
    if (kind === KRAMA_KIND_NONE && krama_lookup !== null) {
      const idx = krama_lookup.get(text);
      if (idx !== undefined) fallback_krama_idx[i] = idx;
    }

    const next_str = entry[2];
    const next_cps = next_cps_list[i];
    let f = next_str && next_str.length > 0 ? COMPACT_FLAG_HAS_NEXT : 0;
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
    fallback_kind,
    fallback_krama_idx,
    custom_back_ref,
    krama_kind,
    flags,
    texts,
    kramas
  };
};

/** first index wins (to not repeat the same key and match lower bound binary search behaviour) */
const make_index_map = (keys: readonly string[]) => {
  const map = new Map<string, number>();
  for (let i = 0; i < keys.length; i++) {
    if (!map.has(keys[i])) map.set(keys[i], i);
  }
  return map;
};

const make_next_cps = (map: readonly RawMapEntry[]) =>
  map.map((entry) => {
    const next = entry[2];
    if (!next || next.length === 0) return null;
    const cps: number[] = [];
    for (const ch of next) {
      const cp = ch.codePointAt(0);
      if (cp !== undefined) cps.push(cp);
    }
    return cps.length > 0 ? cps : null;
  });

const build_typing_runtime = (entries: TypingMapData): TypingMapRuntime => {
  const keys = entries.map((v) => v[0]);
  const map_typing_text_to_krama_map = make_index_map(keys);
  const next_cps_typing_text_to_krama_map = make_next_cps(entries);
  return {
    typing_text_to_krama_map: entries,
    map_typing_text_to_krama_map,
    char_typing_text_to_krama_map: CharIndexTable.from_keys(keys),
    next_cps_typing_text_to_krama_map,
    compact_typing_map: build_compact_trie(
      entries,
      map_typing_text_to_krama_map,
      next_cps_typing_text_to_krama_map,
      null
    ),
    typing_combined_char_table: null
  };
};

const EMPTY_TYPING_RUNTIME: TypingMapRuntime = build_typing_runtime([]);

const attach_typing_runtime = (script_data: ScriptData, runtime: TypingMapRuntime) => {
  script_data.typing_runtime = runtime;
  script_data.typing_text_to_krama_map = runtime.typing_text_to_krama_map;
  script_data.map_typing_text_to_krama_map = runtime.map_typing_text_to_krama_map;
  script_data.char_typing_text_to_krama_map = runtime.char_typing_text_to_krama_map;
  script_data.next_cps_typing_text_to_krama_map = runtime.next_cps_typing_text_to_krama_map;
  script_data.compact_typing_map = runtime.compact_typing_map;
  script_data.typing_combined_char_table = runtime.typing_combined_char_table;
  script_data.typing_loaded = true;
};

/**
 * Lazily loads the shared typing map for `script_data` (cached & shared across scripts with the
 * same `typing_map_ref`). No-op if already loaded or if the script has no typing map (`Normal`).
 */
export const ensureTypingMapLoaded = async (script_data: ScriptData): Promise<void> => {
  if (script_data.typing_loaded) return;
  const ref = script_data.typing_map_ref;
  if (!ref) {
    script_data.typing_loaded = true;
    return;
  }
  const cached = TYPING_MAP_RESOLVED_CACHE.get(ref);
  if (cached !== undefined) {
    attach_typing_runtime(script_data, cached);
    return;
  }
  let promise = TYPING_MAP_PROMISE_CACHE.get(ref);
  if (!promise) {
    promise = fetchTypingMapPayload(ref)
      .then((payload) => {
        const runtime = build_typing_runtime(payload);
        TYPING_MAP_RESOLVED_CACHE.set(ref, runtime);
        return runtime;
      })
      .catch((error) => {
        TYPING_MAP_PROMISE_CACHE.delete(ref);
        throw error;
      });
    TYPING_MAP_PROMISE_CACHE.set(ref, promise);
  }
  const runtime = await promise;
  attach_typing_runtime(script_data, runtime);
};

/**
 * Lazily finishes typing-mode lookups on `to_script_data` that depend on `Normal`'s krama table.
 * Runs at most once per shared typing map.
 */
export const ensureTypingLookups = (
  to_script_data: ScriptData,
  normal_script_data: ScriptData
): CharIndexTable => {
  const shared = to_script_data.typing_runtime;
  if (shared !== null && shared.typing_combined_char_table !== null) {
    to_script_data.typing_combined_char_table = shared.typing_combined_char_table;
    return shared.typing_combined_char_table;
  }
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
  if (shared !== null) {
    shared.typing_combined_char_table = table;
  }
  to_script_data.typing_combined_char_table = table;
  return table;
};

const dead_consonant_sign_index = (
  script_data: OutputScriptData,
  krama_texts: readonly string[],
  krama_kinds: Uint8Array
): number => {
  if (script_data.script_type !== 'brahmic') return -1;
  const halant = script_data.halant;
  return script_data.text_to_krama_map.findIndex(([text, raw_krama]) => {
    if (typeof raw_krama !== 'number') return false;
    if (krama_kinds[raw_krama] === LIST_KIND_VYANJANA) return false;
    if (!text.endsWith(halant)) return false;
    const consonant = text.slice(0, -halant.length);
    if (single_code_point(consonant) === -1) return false;
    const ki = krama_texts.indexOf(consonant);
    return ki !== -1 && krama_kinds[ki] === LIST_KIND_VYANJANA;
  });
};

const get_runtime_script_data = async (
  script_name: script_list_type,
  script_data_: Promise<OutputScriptData>
): Promise<ScriptData> => {
  const script_data = await script_data_;
  const krama_len = script_data.krama_text_arr.length;
  const krama_keys: string[] = Array.from({ length: krama_len });
  const krama_kinds = new Uint8Array(krama_len);
  const krama_flags = new Uint8Array(krama_len);
  const krama_matra_idx = new Int16Array(krama_len).fill(-1);
  const is_brahmic = script_data.script_type === 'brahmic';
  const halant = is_brahmic ? script_data.halant : null;
  const nuqta = is_brahmic ? (script_data.nuqta ?? null) : null;
  for (let i = 0; i < krama_len; i++) {
    const entry = script_data.krama_text_arr[i];
    const text = kramaEntryText(entry);
    krama_keys[i] = text;
    krama_kinds[i] = kramaEntryKind(entry);
    krama_matra_idx[i] = kramaEntryMatraIdx(entry);
    let kf = 0;
    if (halant !== null && text === halant) kf |= KRAMA_FLAG_HALANT;
    if (nuqta !== null && text === nuqta) kf |= KRAMA_FLAG_NUQTA;
    krama_flags[i] = kf;
  }

  const text_to_krama_keys = script_data.text_to_krama_map.map((v) => v[0]);
  const map_krama_text_arr = make_index_map(krama_keys);
  const map_text_to_krama_map = make_index_map(text_to_krama_keys);
  const next_cps_text_to_krama_map = make_next_cps(script_data.text_to_krama_map);

  const custom_map = new Map<string, [number | null, ListKind | undefined]>();
  for (const entry of script_data.custom_script_chars_arr as readonly CustomScriptCharEntry[]) {
    custom_map.set(entry[0], [entry[1], entry[2]]);
  }

  const cachedTyping = script_data.typing_map_ref
    ? TYPING_MAP_RESOLVED_CACHE.get(script_data.typing_map_ref)
    : undefined;
  const initialTyping = cachedTyping ?? EMPTY_TYPING_RUNTIME;

  const resolved: ScriptData = {
    ...script_data,
    map_krama_text_arr,
    char_krama_text_arr: CharIndexTable.from_keys(krama_keys),
    map_text_to_krama_map,
    char_text_to_krama_map: CharIndexTable.from_keys(text_to_krama_keys),
    typing_loaded: !script_data.typing_map_ref || cachedTyping !== undefined,
    typing_runtime: cachedTyping ?? null,
    typing_text_to_krama_map: initialTyping.typing_text_to_krama_map,
    map_typing_text_to_krama_map: initialTyping.map_typing_text_to_krama_map,
    char_typing_text_to_krama_map: initialTyping.char_typing_text_to_krama_map,
    next_cps_text_to_krama_map,
    next_cps_typing_text_to_krama_map: initialTyping.next_cps_typing_text_to_krama_map,
    map_custom_script_chars_arr: custom_map,
    dead_consonant_sign_index: dead_consonant_sign_index(script_data, krama_keys, krama_kinds),
    krama_texts: krama_keys,
    krama_kinds,
    krama_flags,
    krama_matra_idx,
    combined_char_table: build_combined_char_table(text_to_krama_keys, krama_keys),
    typing_combined_char_table: initialTyping.typing_combined_char_table,
    compact_map: build_compact_trie(
      script_data.text_to_krama_map,
      map_text_to_krama_map,
      next_cps_text_to_krama_map,
      map_krama_text_arr
    ),
    compact_typing_map: initialTyping.compact_typing_map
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
