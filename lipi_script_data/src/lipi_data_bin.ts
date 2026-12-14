/**
 * `lipi_data.bin`: the script data, prebuilt lookup tables, compact trie transitions, and
 * custom option rules in one compact binary file, laid out exactly as the libraries read it
 * (in place: no decoding, no runtime table building, near-zero heap). Written by
 * `make-script-data`, committed into each package that embeds it.
 *
 * Everything is little-endian. The file starts with a 192-byte header:
 *
 * | offset | field |
 * | --- | --- |
 * | 0 | magic `LIPIDATA` (8 bytes) |
 * | 8 | format version (u32), `LIPI_DATA_VERSION` |
 * | 12 | total length in bytes (u32) |
 * | 16 | `[offset, count]` (2 x u32) of each of the 22 sections, in `SECTIONS` order |
 *
 * Every section starts at a multiple of 8 bytes so libraries can cast slices directly in place.
 *
 * Key layout choices:
 * - `strs` ends with 8 trailing NUL bytes so hot krama emission can perform a single unaligned
 *   8-byte load for any krama text of length <= 8.
 * - `krama_meta` (4B), `list_meta` (2B), and `compact_maps` (12B) match the exact L1-cache-hot
 *   runtime structs (`KramaMeta`, `ListMeta`, `CompactMapEntry`).
 * - Cold map fields (`map_text_off`, `map_text_len`, `map_krama`) are stored as Struct-of-Arrays
 *   (SoA) with single-element krama lists inlined into a `u16` (and multi-krama lists deduplicated
 *   into `refs` -> `i16s`). Identical map tables (notably `typing_maps` shared across Brahmic
 *   scripts) are deduplicated along with their overflow records.
 * - `krama_hash`, `map_hash`, and `typing_hash` store `u8` slots in `u8s`, only indexing
 *   multi-codepoint keys (single-codepoint lookups hit the direct-indexed `CharTable`s).
 * - `combined_chars` / `typing_combined_chars` serve both combined and map-only single-char
 *   lookups; `krama_chars` and overflow tables store compact `u8` slots in `u8s`. Sparse
 *   non-primary non-ASCII entries are stored as flat sorted `(cp, val)` pairs instead of
 *   128-slot blocks, and all 128-slot blocks and extra slices are deduplicated.
 */
import type { OutputScriptData } from './output_script_data_schema';
import type { CustomOptions } from './_custom_options_type';

export const LIPI_DATA_MAGIC = 'LIPIDATA';
/** Raise when the layout changes: the libraries refuse another version. */
export const LIPI_DATA_VERSION = 3;
export const HEADER_SIZE = 192; // 16 + 22 * 8
/** the `Ref` that is none */
export const NONE_REF = 0xff;
/** an `Option<i16>` that is none */
export const NONE_I16 = -32768;
/** an empty u8 char table slot or overflow index */
export const EMPTY_U8 = 0xff;
/** an empty u16 char table slot */
export const EMPTY_U16 = 0xffff;
/** combined char table tag for passthrough skip chars */
export const SKIP_CHAR_TAG = 0xfffe;
/** combined char table flag: low 15 bits are a direct krama_text_arr index */
export const DIRECT_KRAMA_FLAG = 0x8000;
/** sentinel primary_block_id when a CharTable has no primary non-ASCII block */
export const NO_BLOCK_U32 = 0xffffffff;
/** sentinel char in CompactMapEntry.t0_char / t1_char (UTF-16 surrogate: never a valid Rust char) */
export const NO_CHAR_U16 = 0xd800;
/** bitflag in OverflowRec.d marking a CharTableU8 overflow (vs linear slice) */
export const OVERFLOW_TABLE_FLAG = 0x80000000;

export const KRAMA_FLAG_HALANT = 1 << 29;
export const KRAMA_FLAG_NUQTA = 1 << 30;

export const COMPACT_FLAG_HAS_NEXT = 1 << 2;
export const COMPACT_FLAG_HAS_TRANS = 1 << 3;

/** Minimum entries in the most-populated non-ASCII block to warrant a 128-slot primary block */
const PRIMARY_BLOCK_MIN_POP = 5;

const ALWAYS_SKIP_CHARS = [' ', '\n', '\r', '\t', ',', '!', '@', '?', '%'] as const;

export const SECTIONS = [
  'strs',
  'i16s',
  'u8s',
  'u16s',
  'extra_u16_chars',
  'extra_u16_vals',
  'extra_u8_chars',
  'extra_u8_vals',
  'refs',
  'krama_meta',
  'list_meta',
  'compact_maps',
  'map_text_off',
  'map_text_len',
  'map_krama',
  'ov_recs',
  'ov_chars',
  'ov_targets',
  'customs',
  'scripts',
  'options',
  'rules'
] as const;
export type Section = (typeof SECTIONS)[number];

/** byte size of an element of each section */
export const ELEMENT_SIZE: Record<Section, number> = {
  strs: 1,
  i16s: 2,
  u8s: 1,
  u16s: 2,
  extra_u16_chars: 4,
  extra_u16_vals: 2,
  extra_u8_chars: 4,
  extra_u8_vals: 1,
  refs: 4,
  // packed u32: bits0..14 text_offset, bits14..19 text_len, bits19..22 kind (0..=4),
  // bits22..29 (matra_krama_idx + 1), bit29 halant, bit30 nuqta
  krama_meta: 4,
  // kind u8, matra_krama_idx i8
  list_meta: 2,
  // t0_char u16, t1_char u16, t0_target u8, t1_target u8, overflow_idx u8,
  // single_krama i8, fallback_krama_idx i8, custom_back_ref i8, fallback_list_kind u8,
  // flags u8 (bits0..2 krama_kind, bit2 has_next, bit3 has_trans, bits4..8 char_len)
  compact_maps: 12,
  map_text_off: 2,
  map_text_len: 1,
  // 0xffff: none; 0x0000..0x00ff: a list of one krama k (-1..=254) inline as k + 1;
  // 0x8000|idx: any other list, `refs[idx]` (a list in `i16s`)
  map_krama: 2,
  // a u32, b u32, c u32, d u32 (bit 31 of d: 0 = linear slice, 1 = CharTableU8)
  ov_recs: 16,
  ov_chars: 4,
  ov_targets: 1,
  // text Ref, list_ref i16, back_ref i16
  customs: 8,
  // name Ref (0), id u8 (4), kind u8 (5), schwa_property u8 (6), dead_consonant_sign i8 (7),
  // halant Ref (8), nuqta Ref (12), schwa_character Ref (16),
  // Tables (8B each): kramas (20), maps (28), typing_maps (36), maps_ov (44), typing_ov (52),
  // customs (60), lists (68), krama_hash (76), map_hash (84), typing_hash (92), custom_hash (100),
  // CharTables (16B each): krama_chars (108, u8), combined_chars (124, u16),
  // typing_combined_chars (140, u16)
  scripts: 156,
  // key Ref, from_script_name Ref, from_script_type u32, to_script_name Ref, to_script_type u32,
  // check_in u32, rules Ref
  options: 28,
  // kind u32, use_replace u32, check_in u32, prev Ref, following Ref, replace_with Ref,
  // to_replace Ref, replace_text Ref
  rules: 32
};

const LIST_KINDS = { anya: 1, vyanjana: 2, mAtrA: 3, svara: 4 } as const;

function u8(v: number, what: string): number {
  if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new Error(`${what} does not fit a u8: ${v}`);
  return v;
}
function i8(v: number, what: string): number {
  if (!Number.isInteger(v) || v < -128 || v > 127)
    throw new Error(`${what} does not fit an i8: ${v}`);
  return v;
}
const SCRIPT_TYPES = { brahmic: 1, other: 2, all: 3 } as const;
const CHECK_IN = { input: 1, output: 2 } as const;

const encoder = new TextEncoder();

/**
 * The hash of the lookup tables (the libraries compute it the same way): 4-byte little-endian
 * chunks (the last one zero padded), mixed with a rotate and a multiply, then finalized.
 */
export function hashText(bytes: Uint8Array): number {
  let h = (0x811c9dc5 ^ bytes.length) >>> 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const chunk =
      (bytes[i] |
        ((bytes[i + 1] ?? 0) << 8) |
        ((bytes[i + 2] ?? 0) << 16) |
        ((bytes[i + 3] ?? 0) << 24)) >>>
      0;
    h = (h ^ chunk) >>> 0;
    h = ((h << 13) | (h >>> 19)) >>> 0;
    h = Math.imul(h, 0x9e3779b1) >>> 0;
  }
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return h;
}

/** The codepoint of a text of exactly one codepoint */
function singleCodepoint(text: string): number | null {
  const cps = [...text];
  return cps.length === 1 ? cps[0].codePointAt(0)! : null;
}

/** a `Ref`: `offset << 8 | length` */
function ref(off: number, len: number): number {
  if (off >= 1 << 24 || len >= NONE_REF)
    throw new Error(`does not fit a Ref: offset ${off}, length ${len}`);
  return ((off << 8) | len) >>> 0;
}

type CharTableEncoded = {
  ascii: number;
  primaryBlockId: number;
  primaryBlock: number;
  extra: number;
};

class Writer {
  strs: number[] = [];
  strIndex = new Map<string, [number, number]>();
  i16s: number[] = [];
  i16ListIndex = new Map<string, number>();
  u8s: number[] = [];
  u8SliceIndex = new Map<string, number>();
  u16s: number[] = [];
  u16SlotIndex = new Map<string, number>();
  extra_u16_chars: number[] = [];
  extra_u16_vals: number[] = [];
  extraU16Index = new Map<string, number>();
  extra_u8_chars: number[] = [];
  extra_u8_vals: number[] = [];
  extraU8Index = new Map<string, number>();
  refs: number[] = [];
  multiKramaIndex = new Map<string, number>();
  listMetaIndex = new Map<string, [number, number]>();
  mapTableIndex = new Map<string, [[number, number], [number, number]]>();
  ovLinearIndex = new Map<string, number>();

  // SoA cold map columns
  map_text_off: number[] = [];
  map_text_len: number[] = [];
  map_krama: number[] = [];

  // overflow linear transition pools
  ov_chars: number[] = [];
  ov_targets: number[] = [];

  records: Record<
    | 'krama_meta'
    | 'list_meta'
    | 'compact_maps'
    | 'ov_recs'
    | 'customs'
    | 'scripts'
    | 'options'
    | 'rules',
    DataView[]
  > = {
    krama_meta: [],
    list_meta: [],
    compact_maps: [],
    ov_recs: [],
    customs: [],
    scripts: [],
    options: [],
    rules: []
  };

  /** A text in `strs` (each text stored once), returning `[byteOffset, byteLen]` */
  strParts(text: string): [number, number] {
    const known = this.strIndex.get(text);
    if (known !== undefined) return known;
    const bytes = encoder.encode(text);
    const off = this.strs.length;
    if (off >= 65536 || bytes.length >= NONE_REF)
      throw new Error(`does not fit strParts: offset ${off}, length ${bytes.length}`);
    for (const b of bytes) this.strs.push(b);
    const pair: [number, number] = [off, bytes.length];
    this.strIndex.set(text, pair);
    return pair;
  }
  str(text: string): number {
    const [off, len] = this.strParts(text);
    return ref(off, len);
  }
  optStr(text: string | null | undefined): number {
    return text == null ? NONE_REF : this.str(text);
  }
  i16List(items: readonly number[] | null | undefined): number {
    if (items == null) return NONE_REF;
    const key = items.join(',');
    const known = this.i16ListIndex.get(key);
    if (known !== undefined) return known;
    const off = this.i16s.length;
    for (const v of items) {
      if (!Number.isInteger(v) || v < -32767 || v > 32767) throw new Error(`not an i16: ${v}`);
      this.i16s.push(v);
    }
    const r = ref(off, items.length);
    this.i16ListIndex.set(key, r);
    return r;
  }
  strList(items: readonly string[] | null | undefined): number {
    if (items == null) return NONE_REF;
    const off = this.refs.length;
    for (const t of items) this.refs.push(this.str(t));
    return ref(off, items.length);
  }
  /** Compact `u16` encoding of a map entry's `krama` list */
  encodeMapKrama(items: readonly number[] | null | undefined): number {
    if (items == null) return EMPTY_U16;
    if (items.length === 1 && items[0] >= -1 && items[0] <= 254) return items[0] + 1;
    const key = items.join(',');
    let idx = this.multiKramaIndex.get(key);
    if (idx === undefined) {
      const r = this.i16List(items);
      idx = this.refs.length;
      this.refs.push(r);
      this.multiKramaIndex.set(key, idx);
    }
    if (idx >= 0x7fff) throw new Error('too many multi-krama lists');
    return 0x8000 | idx;
  }
  /** A slice of `u8`s in `u8s`, stored once */
  u8Slice(values: readonly number[]): number {
    const key = values.join(',');
    const known = this.u8SliceIndex.get(key);
    if (known !== undefined) return known;
    const off = this.u8s.length;
    for (const v of values) this.u8s.push(u8(v, 'u8 slice element'));
    this.u8SliceIndex.set(key, off);
    return off;
  }
  /** 128 `u16` slots, stored once */
  slots128U16(values: readonly number[]): number {
    const key = values.join(',');
    const known = this.u16SlotIndex.get(key);
    if (known !== undefined) return known;
    const off = this.u16s.length;
    this.u16s.push(...values);
    this.u16SlotIndex.set(key, off);
    return off;
  }
  /** Deduplicated sorted extra `(cp, u16)` pairs */
  extraU16(pairs: readonly [number, number][]): number {
    if (pairs.length === 0) return NONE_REF;
    const key = pairs.map(([cp, v]) => `${cp}:${v}`).join(',');
    const known = this.extraU16Index.get(key);
    if (known !== undefined) return known;
    const off = this.extra_u16_chars.length;
    for (const [cp, v] of pairs) {
      this.extra_u16_chars.push(cp);
      this.extra_u16_vals.push(v);
    }
    const r = ref(off, pairs.length);
    this.extraU16Index.set(key, r);
    return r;
  }
  /** Deduplicated sorted extra `(cp, u8)` pairs */
  extraU8(pairs: readonly [number, number][]): number {
    if (pairs.length === 0) return NONE_REF;
    const key = pairs.map(([cp, v]) => `${cp}:${v}`).join(',');
    const known = this.extraU8Index.get(key);
    if (known !== undefined) return known;
    const off = this.extra_u8_chars.length;
    for (const [cp, v] of pairs) {
      this.extra_u8_chars.push(cp);
      this.extra_u8_vals.push(u8(v, 'extra_u8_val'));
    }
    const r = ref(off, pairs.length);
    this.extraU8Index.set(key, r);
    return r;
  }
  record(section: keyof Writer['records']): DataView {
    const view = new DataView(new ArrayBuffer(ELEMENT_SIZE[section]));
    this.records[section].push(view);
    return view;
  }

  /**
   * text -> first index, as a hash table of `u8` slots in `u8s`: `[off, len]`.
   * When `multiOnly` is true, single-codepoint texts are omitted (they hit `CharTable`).
   */
  hashTable(texts: readonly string[], multiOnly: boolean): [number, number] {
    if (texts.length >= EMPTY_U8) throw new Error('too many texts for u8 hash slots');
    const filtered: [number, string][] = [];
    const seen = new Set<string>();
    texts.forEach((text, i) => {
      if (seen.has(text)) return;
      seen.add(text);
      if (multiOnly && singleCodepoint(text) !== null) return;
      filtered.push([i, text]);
    });
    if (filtered.length === 0) return [0, 0];
    let size = 4;
    while (size < filtered.length * 2) size *= 2;
    const slots: number[] = Array.from({ length: size }, () => 0);
    for (const [i, text] of filtered) {
      let slot = hashText(encoder.encode(text)) & (size - 1);
      while (slots[slot] !== 0) slot = (slot + 1) & (size - 1);
      slots[slot] = i + 1;
    }
    const off = this.u8Slice(slots);
    return [off, size];
  }

  /**
   * codepoint -> value `u16` (first entry wins), in the layout `CharIndexTable` reads:
   * ASCII 128 slots, most-populated non-ASCII block (>= PRIMARY_BLOCK_MIN_POP) as `primaryBlock`,
   * remaining non-ASCII entries as sorted `(cp, val)` pairs in `extra_u16_*`.
   */
  charTableU16(entries: Iterable<[number, number]>): CharTableEncoded {
    const ascii: number[] = Array.from({ length: 128 }, () => EMPTY_U16);
    const blocks: { id: number; values: number[]; population: number }[] = [];
    for (const [cp, val] of entries) {
      if (val < 0 || val >= EMPTY_U16) throw new Error(`charTableU16 value out of range: ${val}`);
      if (cp < 128) {
        if (ascii[cp] === EMPTY_U16) ascii[cp] = val;
        continue;
      }
      const id = cp >> 7;
      let block = blocks.find((b) => b.id === id);
      if (!block) {
        block = { id, values: Array.from({ length: 128 }, () => EMPTY_U16), population: 0 };
        blocks.push(block);
      }
      if (block.values[cp & 127] === EMPTY_U16) {
        block.values[cp & 127] = val;
        block.population++;
      }
    }
    const sorted = blocks
      .map((b, i) => ({ b, i }))
      .sort((x, y) => y.b.population - x.b.population || x.i - y.i);
    const asciiOff = this.slots128U16(ascii);
    const emptyBlock = this.slots128U16(Array.from({ length: 128 }, () => EMPTY_U16));
    let primaryBlockId = NO_BLOCK_U32;
    let primaryBlock = emptyBlock;
    let extraStart = 0;
    if (sorted.length > 0 && sorted[0].b.population >= PRIMARY_BLOCK_MIN_POP) {
      primaryBlockId = sorted[0].b.id;
      primaryBlock = this.slots128U16(sorted[0].b.values);
      extraStart = 1;
    }
    const extraPairs: [number, number][] = [];
    for (let i = extraStart; i < sorted.length; i++) {
      const b = sorted[i].b;
      for (let slot = 0; slot < 128; slot++) {
        const v = b.values[slot];
        if (v !== EMPTY_U16) extraPairs.push([(b.id << 7) | slot, v]);
      }
    }
    extraPairs.sort((a, b) => a[0] - b[0]);
    return {
      ascii: asciiOff,
      primaryBlockId,
      primaryBlock,
      extra: this.extraU16(extraPairs)
    };
  }

  /**
   * codepoint -> value `u8` (first entry wins, `0xff` empty), in the layout `CharIndexTableU8`
   * reads (`u8s` + `extra_u8_*`).
   */
  charTableU8(entries: Iterable<[number, number]>): CharTableEncoded {
    const ascii: number[] = Array.from({ length: 128 }, () => EMPTY_U8);
    const blocks: { id: number; values: number[]; population: number }[] = [];
    for (const [cp, val] of entries) {
      if (val < 0 || val >= EMPTY_U8) throw new Error(`charTableU8 value out of range: ${val}`);
      if (cp < 128) {
        if (ascii[cp] === EMPTY_U8) ascii[cp] = val;
        continue;
      }
      const id = cp >> 7;
      let block = blocks.find((b) => b.id === id);
      if (!block) {
        block = { id, values: Array.from({ length: 128 }, () => EMPTY_U8), population: 0 };
        blocks.push(block);
      }
      if (block.values[cp & 127] === EMPTY_U8) {
        block.values[cp & 127] = val;
        block.population++;
      }
    }
    const sorted = blocks
      .map((b, i) => ({ b, i }))
      .sort((x, y) => y.b.population - x.b.population || x.i - y.i);
    const asciiOff = this.u8Slice(ascii);
    const emptyBlock = this.u8Slice(Array.from({ length: 128 }, () => EMPTY_U8));
    let primaryBlockId = NO_BLOCK_U32;
    let primaryBlock = emptyBlock;
    let extraStart = 0;
    if (sorted.length > 0 && sorted[0].b.population >= PRIMARY_BLOCK_MIN_POP) {
      primaryBlockId = sorted[0].b.id;
      primaryBlock = this.u8Slice(sorted[0].b.values);
      extraStart = 1;
    }
    const extraPairs: [number, number][] = [];
    for (let i = extraStart; i < sorted.length; i++) {
      const b = sorted[i].b;
      for (let slot = 0; slot < 128; slot++) {
        const v = b.values[slot];
        if (v !== EMPTY_U8) extraPairs.push([(b.id << 7) | slot, v]);
      }
    }
    extraPairs.sort((a, b) => a[0] - b[0]);
    return {
      ascii: asciiOff,
      primaryBlockId,
      primaryBlock,
      extra: this.extraU8(extraPairs)
    };
  }

  charTableU8Texts(texts: readonly string[]): CharTableEncoded {
    const entries: [number, number][] = [];
    texts.forEach((text, i) => {
      const cp = singleCodepoint(text);
      if (cp !== null) entries.push([cp, i]);
    });
    return this.charTableU8(entries);
  }

  /** Write an `OverflowRec` for `rest` (`trans_buf[2..]`), returning its global record index */
  overflowRec(rest: readonly [number, number][]): number {
    const idx = this.records.ov_recs.length;
    const v = this.record('ov_recs');
    if (rest.length <= 4) {
      const key = rest.map(([ch, target]) => `${ch}:${target}`).join(',');
      let off = this.ovLinearIndex.get(key);
      if (off === undefined) {
        off = this.ov_chars.length;
        for (const [ch, target] of rest) {
          this.ov_chars.push(ch);
          this.ov_targets.push(u8(target, 'an overflow target'));
        }
        this.ovLinearIndex.set(key, off);
      }
      v.setUint32(0, off, true);
      v.setUint32(4, rest.length, true);
      v.setUint32(8, 0, true);
      v.setUint32(12, 0, true); // bit 31 = 0 (linear slice)
    } else {
      const ct = this.charTableU8(rest);
      if ((ct.extra & OVERFLOW_TABLE_FLAG) !== 0)
        throw new Error('overflow extra Ref collides with table flag');
      v.setUint32(0, ct.ascii, true);
      v.setUint32(4, ct.primaryBlockId, true);
      v.setUint32(8, ct.primaryBlock, true);
      v.setUint32(12, (ct.extra | OVERFLOW_TABLE_FLAG) >>> 0, true);
    }
    return idx;
  }
}

function setRef(view: DataView, at: number, r: number) {
  view.setUint32(at, r, true);
}
function setTable(view: DataView, at: number, [off, len]: [number, number]) {
  view.setUint32(at, off, true);
  view.setUint32(at + 4, len, true);
}
function setCharTable(view: DataView, at: number, ct: CharTableEncoded) {
  view.setUint32(at, ct.ascii, true);
  view.setUint32(at + 4, ct.primaryBlockId, true);
  view.setUint32(at + 8, ct.primaryBlock, true);
  view.setUint32(at + 12, ct.extra, true);
}
const optI16 = (v: number | null | undefined) => (v == null ? NONE_I16 : v);

function firstIndexMap(texts: readonly string[]): Map<string, number> {
  const m = new Map<string, number>();
  texts.forEach((t, i) => {
    if (!m.has(t)) m.set(t, i);
  });
  return m;
}

/** Index in `text_to_krama_map` of a sign written as a consonant + halant (the Tamil anusvAra ம்) */
function deadConsonantSignIndex(data: OutputScriptData): number {
  if (data.script_type !== 'brahmic') return -1;
  const halant = data.halant;
  const listItem = (kramaIndex: number | undefined) => {
    if (kramaIndex === undefined || kramaIndex < 0) return undefined;
    const li = data.krama_text_arr[kramaIndex]?.[1];
    return li == null ? undefined : data.list[li];
  };
  return data.text_to_krama_map.findIndex(([text, map]) => {
    const krama = map.krama;
    if (!krama || krama.length !== 1) return false;
    if (listItem(krama[0])?.type === 'vyanjana') return false;
    if (!text.endsWith(halant)) return false;
    const consonant = text.slice(0, text.length - halant.length);
    if (singleCodepoint(consonant) === null) return false;
    const ki = data.krama_text_arr.findIndex(([t]) => t === consonant);
    return listItem(ki === -1 ? undefined : ki)?.type === 'vyanjana';
  });
}

function writeMaps(
  w: Writer,
  entries: OutputScriptData['text_to_krama_map'] | OutputScriptData['typing_text_to_krama_map'],
  kramaLookup: Map<string, number>,
  listMetas: readonly { kind: number; matraIdx: number }[]
): [[number, number], [number, number]] {
  if (entries.length === 0)
    return [
      [0, 0],
      [0, 0]
    ];
  if (entries.length >= EMPTY_U8)
    throw new Error(`too many map entries for u8 targets: ${entries.length}`);

  const mapLookup = firstIndexMap(entries.map(([t]) => t));

  // Build canonical rows first so identical tables (notably shared typing_maps) deduplicate completely.
  type PendingRow = {
    to: number;
    tl: number;
    mk: number;
    t0Char: number;
    t1Char: number;
    t0Target: number;
    t1Target: number;
    ovRest: [number, number][] | null;
    singleKrama: number;
    fallbackKramaIdx: number;
    customBackRef: number;
    fallbackListKind: number;
    flags: number;
  };
  const pending: PendingRow[] = [];
  const keyParts: string[] = [];

  for (const [text, map] of entries) {
    const [to, tl] = w.strParts(text);
    const mk = w.encodeMapKrama(map.krama);

    const charLen = [...text].length;
    if (charLen > 15) throw new Error(`map key too long for 4-bit char_len: ${text}`);
    const hasNext = map.next != null && map.next.length > 0;
    const krama = map.krama;
    const singleKrama = krama != null && krama.length === 1 && krama[0] >= 0 ? krama[0] : -1;
    let kramaKind = 0; // 0=None, 1=HasOutput, 2=PrefixOnly
    if (krama != null) {
      if (krama.some((k) => k !== -1)) kramaKind = 1;
      else if (krama.includes(-1)) kramaKind = 2;
    }
    const fallbackKramaIdx = kramaKind === 0 ? (kramaLookup.get(text) ?? -1) : -1;

    let fallbackListKind = 0;
    if (map.fallback_list_ref != null) {
      const lm = listMetas[map.fallback_list_ref];
      if (!lm) throw new Error(`invalid fallback_list_ref: ${map.fallback_list_ref}`);
      if (lm.matraIdx !== -1)
        throw new Error(`fallback_list_ref points to a svara with matra: ${map.fallback_list_ref}`);
      fallbackListKind = lm.kind;
    }

    const customBackRef = 'custom_back_ref' in map ? (map.custom_back_ref ?? -1) : -1;

    const bmpTrans: [number, number][] = [];
    const extraTrans: [number, number][] = [];
    for (const nextS of map.next ?? []) {
      const ch = singleCodepoint(nextS);
      if (ch !== null) {
        const nextIdx = mapLookup.get(text + nextS);
        if (nextIdx !== undefined) {
          if (ch <= 0xffff && ch !== NO_CHAR_U16 && bmpTrans.length < 2) {
            bmpTrans.push([ch, nextIdx]);
          } else {
            extraTrans.push([ch, nextIdx]);
          }
        }
      }
    }

    const t0Char = bmpTrans.length > 0 ? bmpTrans[0][0] : NO_CHAR_U16;
    const t0Target = bmpTrans.length > 0 ? bmpTrans[0][1] : 0;
    const t1Char = bmpTrans.length > 1 ? bmpTrans[1][0] : NO_CHAR_U16;
    const t1Target = bmpTrans.length > 1 ? bmpTrans[1][1] : 0;
    const ovRest = extraTrans.length > 0 ? extraTrans : null;
    const hasTrans = bmpTrans.length > 0 || extraTrans.length > 0;

    let flags = (charLen << 4) | (kramaKind & 3);
    if (hasNext) flags |= COMPACT_FLAG_HAS_NEXT;
    if (hasTrans) flags |= COMPACT_FLAG_HAS_TRANS;

    pending.push({
      to,
      tl,
      mk,
      t0Char,
      t1Char,
      t0Target,
      t1Target,
      ovRest,
      singleKrama,
      fallbackKramaIdx,
      customBackRef,
      fallbackListKind,
      flags
    });
    const ovKey = ovRest ? ovRest.map(([c, t]) => `${c}:${t}`).join('.') : '';
    keyParts.push(
      `${to},${tl},${mk},${t0Char},${t1Char},${t0Target},${t1Target},${ovKey},${singleKrama},${fallbackKramaIdx},${customBackRef},${fallbackListKind},${flags}`
    );
  }

  const tableKey = keyParts.join(';');
  const known = w.mapTableIndex.get(tableKey);
  if (known !== undefined) return known;

  const off = w.records.compact_maps.length;
  const ovBase = w.records.ov_recs.length;

  for (const row of pending) {
    w.map_text_off.push(row.to);
    w.map_text_len.push(row.tl);
    w.map_krama.push(row.mk);

    const overflowIdx = row.ovRest ? w.overflowRec(row.ovRest) - ovBase : EMPTY_U8;
    if (row.ovRest && overflowIdx >= EMPTY_U8) throw new Error('overflow_idx does not fit in u8');

    const v = w.record('compact_maps');
    v.setUint16(0, row.t0Char, true);
    v.setUint16(2, row.t1Char, true);
    v.setUint8(4, u8(row.t0Target, 't0_target'));
    v.setUint8(5, u8(row.t1Target, 't1_target'));
    v.setUint8(6, overflowIdx);
    v.setInt8(7, i8(row.singleKrama, 'single_krama'));
    v.setInt8(8, i8(row.fallbackKramaIdx, 'fallback_krama_idx'));
    v.setInt8(9, i8(row.customBackRef, 'custom_back_ref'));
    v.setUint8(10, row.fallbackListKind);
    v.setUint8(11, row.flags);
  }

  const res: [[number, number], [number, number]] = [
    [off, entries.length],
    [ovBase, w.records.ov_recs.length - ovBase]
  ];
  w.mapTableIndex.set(tableKey, res);
  return res;
}

const ALWAYS_SKIP_SET = new Set<string>(ALWAYS_SKIP_CHARS);

function combinedCharEntries(
  mapTexts: readonly string[],
  kramaTexts: readonly string[]
): [number, number][] {
  const entries: [number, number][] = [];
  for (const ch of ALWAYS_SKIP_CHARS) entries.push([ch.codePointAt(0)!, SKIP_CHAR_TAG]);
  if (mapTexts.length > 0x8000 || kramaTexts.length > 0x7ffe)
    throw new Error('too many entries for a combined char table');
  mapTexts.forEach((t, i) => {
    // Combined tables also serve map-only single-char lookups (`v < DIRECT_KRAMA_FLAG`),
    // so skip chars must not shadow any single-codepoint map key.
    if (ALWAYS_SKIP_SET.has(t))
      throw new Error(`ALWAYS_SKIP_CHARS collides with map key: ${JSON.stringify(t)}`);
    const cp = singleCodepoint(t);
    if (cp !== null) entries.push([cp, i]);
  });
  kramaTexts.forEach((t, i) => {
    const cp = singleCodepoint(t);
    if (cp !== null) entries.push([cp, i | DIRECT_KRAMA_FLAG]);
  });
  entries.push(['~'.codePointAt(0)!, SKIP_CHAR_TAG]);
  return entries;
}

/** script record (156 bytes):
 * 0 name Ref, 4 id u8, 5 kind u8 (1 brahmic 2 other), 6 schwa_property u8, 7 dead_consonant_sign i8 (-1 none),
 * 8 halant Ref, 12 nuqta Ref, 16 schwa_character Ref,
 * 20 kramas Table, 28 maps Table, 36 typing_maps Table, 44 maps_ov Table, 52 typing_ov Table,
 * 60 customs Table, 68 lists Table,
 * 76 krama_hash Table, 84 map_hash Table, 92 typing_hash Table, 100 custom_hash Table (in u8s),
 * 108 krama_chars CharTableRec (u8), 124 combined_chars CharTableRec (u16),
 * 140 typing_combined_chars CharTableRec (u16) */
function writeScript(
  w: Writer,
  data: OutputScriptData,
  normalKramaTexts: readonly string[],
  normalKramaLookup: Map<string, number>
) {
  const listMetas: { kind: number; matraIdx: number }[] = [];
  for (const item of data.list) {
    const kind = LIST_KINDS[item.type as keyof typeof LIST_KINDS];
    const matraIdx =
      'mAtrA_krama_ref' in item && item.mAtrA_krama_ref.length > 0 ? item.mAtrA_krama_ref[0] : -1;
    listMetas.push({ kind, matraIdx });
  }
  const listKey = listMetas.map((m) => `${m.kind}:${m.matraIdx}`).join(',');
  let listsTable = w.listMetaIndex.get(listKey);
  if (listsTable === undefined) {
    const listsOff = w.records.list_meta.length;
    for (const m of listMetas) {
      const lv = w.record('list_meta');
      lv.setUint8(0, m.kind);
      lv.setInt8(1, i8(m.matraIdx, 'list_meta matra_krama_idx'));
    }
    listsTable = [listsOff, listMetas.length];
    w.listMetaIndex.set(listKey, listsTable);
  }

  const halantStr = data.script_type === 'brahmic' ? data.halant : null;
  const nuqtaStr = data.script_type === 'brahmic' ? (data.nuqta ?? null) : null;

  const kramasOff = w.records.krama_meta.length;
  for (const [text, listRef] of data.krama_text_arr) {
    const [to, tl] = w.strParts(text);
    if (to >= 1 << 14) throw new Error(`krama text_offset does not fit 14 bits: ${to}`);
    if (tl >= 1 << 5) throw new Error(`krama text_len does not fit 5 bits: ${tl}`);
    const lm = listRef != null && listRef >= 0 ? listMetas[listRef] : undefined;
    const kind = lm ? lm.kind : 0;
    const matraEncoded = (lm ? lm.matraIdx : -1) + 1;
    if (matraEncoded < 0 || matraEncoded >= 1 << 7)
      throw new Error(`krama matra_krama_idx does not fit 7 bits: ${matraEncoded - 1}`);
    let packed = (to | (tl << 14) | (kind << 19) | (matraEncoded << 22)) >>> 0;
    if (halantStr !== null && text === halantStr) packed = (packed | KRAMA_FLAG_HALANT) >>> 0;
    if (nuqtaStr !== null && text === nuqtaStr) packed = (packed | KRAMA_FLAG_NUQTA) >>> 0;
    const kv = w.record('krama_meta');
    kv.setUint32(0, packed, true);
  }

  const kramaTexts = data.krama_text_arr.map(([t]) => t);
  const mapTexts = data.text_to_krama_map.map(([t]) => t);
  const typingTexts = data.typing_text_to_krama_map.map(([t]) => t);
  const customTexts = data.custom_script_chars_arr.map(([t]) => t);
  const kramaLookup = firstIndexMap(kramaTexts);

  const [maps, mapsOv] = writeMaps(w, data.text_to_krama_map, kramaLookup, listMetas);
  const [typingMaps, typingOv] = writeMaps(
    w,
    data.typing_text_to_krama_map,
    normalKramaLookup,
    listMetas
  );

  const customsOff = w.records.customs.length;
  for (const [text, listRef, backRef] of data.custom_script_chars_arr) {
    const cv = w.record('customs');
    setRef(cv, 0, w.str(text));
    cv.setInt16(4, optI16(listRef), true);
    cv.setInt16(6, optI16(backRef), true);
  }

  const v = w.record('scripts');
  setRef(v, 0, w.str(data.script_name));
  v.setUint8(4, u8(data.script_id, 'script_id'));
  v.setUint8(5, data.script_type === 'brahmic' ? 1 : 2);
  v.setUint8(6, data.script_type === 'brahmic' && data.schwa_property ? 1 : 0);
  v.setInt8(7, i8(deadConsonantSignIndex(data), 'dead_consonant_sign'));
  setRef(v, 8, w.optStr(halantStr));
  setRef(v, 12, w.optStr(nuqtaStr));
  setRef(v, 16, w.optStr(data.script_type === 'other' ? data.schwa_character : null));

  setTable(v, 20, [kramasOff, data.krama_text_arr.length]);
  setTable(v, 28, maps);
  setTable(v, 36, typingMaps);
  setTable(v, 44, mapsOv);
  setTable(v, 52, typingOv);
  setTable(v, 60, [customsOff, data.custom_script_chars_arr.length]);
  setTable(v, 68, listsTable);

  setTable(v, 76, w.hashTable(kramaTexts, true));
  setTable(v, 84, w.hashTable(mapTexts, true));
  setTable(v, 92, w.hashTable(typingTexts, true));
  setTable(v, 100, w.hashTable(customTexts, false));

  setCharTable(v, 108, w.charTableU8Texts(kramaTexts));
  setCharTable(v, 124, w.charTableU16(combinedCharEntries(mapTexts, kramaTexts)));
  setCharTable(v, 140, w.charTableU16(combinedCharEntries(typingTexts, normalKramaTexts)));
}

type Rule = CustomOptions[string]['rules'][number] & { use_replace?: boolean };

function writeRule(w: Writer, rule: Rule) {
  const v = w.record('rules');
  v.setUint32(0, rule.type === 'replace_prev_krama_keys' ? 0 : 1, true);
  v.setUint32(4, rule.use_replace === undefined ? 0 : rule.use_replace ? 2 : 1, true);
  v.setUint32(8, rule.check_in === undefined ? 0 : CHECK_IN[rule.check_in], true);
  if (rule.type === 'replace_prev_krama_keys') {
    setRef(v, 12, w.i16List(rule.prev));
    setRef(v, 16, w.i16List(rule.following));
    setRef(v, 20, w.i16List(rule.replace_with));
    setRef(v, 24, NONE_REF);
    setRef(v, 28, NONE_REF);
    return;
  }
  setRef(v, 12, NONE_REF);
  setRef(v, 16, NONE_REF);
  setRef(v, 20, w.i16List(rule.replace_with));
  const groups = rule.to_replace.map((g) => w.i16List(g));
  const off = w.refs.length;
  w.refs.push(...groups);
  setRef(v, 24, ref(off, groups.length));
  setRef(v, 28, w.optStr(rule.replace_text));
}

function writeOption(w: Writer, key: string, option: CustomOptions[string]) {
  const rulesOff = w.records.rules.length;
  for (const rule of option.rules) writeRule(w, rule);
  const v = w.record('options');
  setRef(v, 0, w.str(key));
  setRef(v, 4, w.strList(option.from_script_name));
  v.setUint32(8, option.from_script_type ? SCRIPT_TYPES[option.from_script_type] : 0, true);
  setRef(v, 12, w.strList(option.to_script_name));
  v.setUint32(16, option.to_script_type ? SCRIPT_TYPES[option.to_script_type] : 0, true);
  v.setUint32(20, CHECK_IN[option.check_in], true);
  setRef(v, 24, ref(rulesOff, option.rules.length));
}

/**
 * Encodes the data of `scripts` (in `script_list.json` order) and the custom options (in
 * `custom_options.json` order) as `lipi_data.bin`.
 */
export function encodeLipiData(
  scripts: readonly OutputScriptData[],
  customOptions: CustomOptions
): Uint8Array {
  const normalScript = scripts.find((s) => s.script_name === 'Normal');
  if (!normalScript) throw new Error('Normal script missing from script data');
  const normalKramaTexts = normalScript.krama_text_arr.map(([t]) => t);
  const normalKramaLookup = firstIndexMap(normalKramaTexts);

  const w = new Writer();
  for (const s of scripts) writeScript(w, s, normalKramaTexts, normalKramaLookup);
  for (const [key, option] of Object.entries(customOptions)) writeOption(w, key, option);

  // Append 8 trailing NUL bytes to `strs` so hot krama emission can safely do a single
  // unaligned 8-byte read for any krama entry of length <= 8.
  for (let i = 0; i < 8; i++) w.strs.push(0);

  const typed = (
    arr: readonly number[],
    size: number,
    write: (v: DataView, i: number, x: number) => void
  ) => {
    const b = new Uint8Array(arr.length * size);
    const v = new DataView(b.buffer);
    for (let i = 0; i < arr.length; i++) write(v, i, arr[i]);
    return b;
  };
  const viewsBytes = (views: readonly DataView[], size: number) => {
    const b = new Uint8Array(views.length * size);
    views.forEach((view, i) => b.set(new Uint8Array(view.buffer), i * size));
    return b;
  };

  const bytes: Record<Section, Uint8Array> = {
    strs: Uint8Array.from(w.strs),
    i16s: typed(w.i16s, 2, (v, i, x) => v.setInt16(i * 2, x, true)),
    u8s: Uint8Array.from(w.u8s),
    u16s: typed(w.u16s, 2, (v, i, x) => v.setUint16(i * 2, x, true)),
    extra_u16_chars: typed(w.extra_u16_chars, 4, (v, i, x) => v.setUint32(i * 4, x, true)),
    extra_u16_vals: typed(w.extra_u16_vals, 2, (v, i, x) => v.setUint16(i * 2, x, true)),
    extra_u8_chars: typed(w.extra_u8_chars, 4, (v, i, x) => v.setUint32(i * 4, x, true)),
    extra_u8_vals: Uint8Array.from(w.extra_u8_vals),
    refs: typed(w.refs, 4, (v, i, x) => setRef(v, i * 4, x)),
    krama_meta: viewsBytes(w.records.krama_meta, ELEMENT_SIZE.krama_meta),
    list_meta: viewsBytes(w.records.list_meta, ELEMENT_SIZE.list_meta),
    compact_maps: viewsBytes(w.records.compact_maps, ELEMENT_SIZE.compact_maps),
    map_text_off: typed(w.map_text_off, 2, (v, i, x) => v.setUint16(i * 2, x, true)),
    map_text_len: Uint8Array.from(w.map_text_len),
    map_krama: typed(w.map_krama, 2, (v, i, x) => v.setUint16(i * 2, x, true)),
    ov_recs: viewsBytes(w.records.ov_recs, ELEMENT_SIZE.ov_recs),
    ov_chars: typed(w.ov_chars, 4, (v, i, x) => v.setUint32(i * 4, x, true)),
    ov_targets: Uint8Array.from(w.ov_targets),
    customs: viewsBytes(w.records.customs, ELEMENT_SIZE.customs),
    scripts: viewsBytes(w.records.scripts, ELEMENT_SIZE.scripts),
    options: viewsBytes(w.records.options, ELEMENT_SIZE.options),
    rules: viewsBytes(w.records.rules, ELEMENT_SIZE.rules)
  };

  const counts: Record<Section, number> = {
    strs: w.strs.length,
    i16s: w.i16s.length,
    u8s: w.u8s.length,
    u16s: w.u16s.length,
    extra_u16_chars: w.extra_u16_chars.length,
    extra_u16_vals: w.extra_u16_vals.length,
    extra_u8_chars: w.extra_u8_chars.length,
    extra_u8_vals: w.extra_u8_vals.length,
    refs: w.refs.length,
    krama_meta: w.records.krama_meta.length,
    list_meta: w.records.list_meta.length,
    compact_maps: w.records.compact_maps.length,
    map_text_off: w.map_text_off.length,
    map_text_len: w.map_text_len.length,
    map_krama: w.map_krama.length,
    ov_recs: w.records.ov_recs.length,
    ov_chars: w.ov_chars.length,
    ov_targets: w.ov_targets.length,
    customs: w.records.customs.length,
    scripts: w.records.scripts.length,
    options: w.records.options.length,
    rules: w.records.rules.length
  };

  let total = HEADER_SIZE;
  const offsets = {} as Record<Section, number>;
  for (const s of SECTIONS) {
    total = Math.ceil(total / 8) * 8;
    offsets[s] = total;
    total += bytes[s].length;
  }
  total = Math.ceil(total / 8) * 8;
  const out = new Uint8Array(total);
  const header = new DataView(out.buffer);
  out.set(encoder.encode(LIPI_DATA_MAGIC), 0);
  header.setUint32(8, LIPI_DATA_VERSION, true);
  header.setUint32(12, total, true);
  SECTIONS.forEach((s, i) => {
    header.setUint32(16 + i * 8, offsets[s], true);
    header.setUint32(20 + i * 8, counts[s], true);
    out.set(bytes[s], offsets[s]);
  });
  if (16 + SECTIONS.length * 8 > HEADER_SIZE) throw new Error('the header is too small');
  return out;
}
