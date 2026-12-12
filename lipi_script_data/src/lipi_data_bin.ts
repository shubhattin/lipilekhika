/**
 * `lipi_data.bin`: the script data, prebuilt lookup tables, compact trie transitions, and
 * custom option rules in one compact binary file, laid out exactly as the libraries read it
 * (in place: no decoding, no runtime table building, near-zero heap). Written by
 * `make-script-data`, committed into each package that embeds it.
 *
 * Everything is little-endian. The file starts with a 160-byte header:
 *
 * | offset | field |
 * | --- | --- |
 * | 0 | magic `LIPIDATA` (8 bytes) |
 * | 8 | format version (u32), `LIPI_DATA_VERSION` |
 * | 12 | total length in bytes (u32) |
 * | 16 | `[offset, count]` (2 x u32) of each of the 18 sections, in `SECTIONS` order |
 *
 * Every section starts at a multiple of 8 bytes so libraries can cast slices directly in place.
 *
 * Key layout choices:
 * - `strs` ends with 8 trailing NUL bytes so hot krama emission can perform a single unaligned
 *   8-byte load for any krama text of length <= 8.
 * - `krama_meta` (8B), `list_meta` (4B), and `compact_maps` (24B) match the exact L1-cache-hot
 *   runtime structs (`KramaMeta`, `ListMeta`, `CompactMapEntry`).
 * - Cold map fields (`map_text_off`, `map_text_len`, `map_krama`) are stored as Struct-of-Arrays
 *   (SoA) with single-element krama lists inlined into a `u16` (and multi-krama lists deduplicated
 *   into `refs` -> `i16s`) for high gzip/brotli compressibility.
 * - `krama_hash`, `map_hash`, and `typing_hash` only index multi-codepoint keys (single-codepoint
 *   lookups hit the direct-indexed `CharTable`s with inline primary blocks).
 * - All 128-slot `u16` blocks across all `CharTable`s and overflow tables are deduplicated in `u16s`.
 */
import type { OutputScriptData } from './output_script_data_schema';
import type { CustomOptions } from './_custom_options_type';

export const LIPI_DATA_MAGIC = 'LIPIDATA';
/** Raise when the layout changes: the libraries refuse another version. */
export const LIPI_DATA_VERSION = 2;
export const HEADER_SIZE = 160; // 16 + 18 * 8
/** the `Ref` that is none */
export const NONE_REF = 0xff;
/** an `Option<i16>` that is none */
export const NONE_I16 = -32768;
/** an empty char table slot */
export const EMPTY_U16 = 0xffff;
/** combined char table tag for passthrough skip chars */
export const SKIP_CHAR_TAG = 0xfffe;
/** combined char table flag: low 15 bits are a direct krama_text_arr index */
export const DIRECT_KRAMA_FLAG = 0x8000;
/** sentinel primary_block_id when a CharTable has no non-ASCII blocks */
export const NO_BLOCK_U32 = 0xffffffff;
/** sentinel char in CompactMapEntry.t0_char / t1_char */
export const NO_CHAR_U32 = 0xffffffff;
/** bitflag in OverflowRec.d marking a CharTable overflow (vs linear slice) */
export const OVERFLOW_TABLE_FLAG = 0x80000000;

export const KRAMA_FLAG_HALANT = 1 << 0;
export const KRAMA_FLAG_NUQTA = 1 << 1;

export const COMPACT_FLAG_HAS_NEXT = 1 << 0;
export const COMPACT_FLAG_HAS_TRANS = 1 << 1;

const ALWAYS_SKIP_CHARS = [' ', '\n', '\r', '\t', ',', '!', '@', '?', '%'] as const;

export const SECTIONS = [
  'strs',
  'i16s',
  'u16s',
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
  'blocks',
  'scripts',
  'options',
  'rules'
] as const;
export type Section = (typeof SECTIONS)[number];

/** byte size of an element of each section */
export const ELEMENT_SIZE: Record<Section, number> = {
  strs: 1,
  i16s: 2,
  u16s: 2,
  refs: 4,
  // text_offset u16, text_len u8, kind u8 (0 none 1 anya 2 vyanjana 3 matra 4 svara),
  // matra_krama_idx i16, flags u16
  krama_meta: 8,
  // kind u8, pad u8, matra_krama_idx i16
  list_meta: 4,
  // t0_char u32, t1_char u32, t0_target u16, t1_target u16, overflow_idx u16,
  // single_krama i16, fallback_list_ref i16, fallback_krama_idx i16, custom_back_ref i16,
  // krama_kind u8, flags u8 (bit0 has_next, bit1 has_trans, bits2..7 char_len)
  compact_maps: 24,
  map_text_off: 2,
  map_text_len: 1,
  // 0xffff: none; 0x0000..0x00ff: a list of one krama k (-1..=254) inline as k + 1;
  // 0x8000|idx: any other list, `refs[idx]` (a list in `i16s`)
  map_krama: 2,
  // a u32, b u32, c u32, d u32 (bit 31 of d: 0 = linear slice, 1 = CharTable)
  ov_recs: 16,
  ov_chars: 4,
  ov_targets: 2,
  // text Ref, list_ref i16, back_ref i16
  customs: 8,
  // id u32, values u32 (offset in u16s)
  blocks: 8,
  // name Ref, id u32, kind u32 (1 brahmic 2 other), schwa_property u32, halant Ref, nuqta Ref,
  // schwa_character Ref, dead_consonant_sign i32 (-1 none), then `[offset, count]` (2 x u32) of
  // its records: kramas (krama_meta), maps and typing_maps (compact_maps and the map_* columns),
  // ov_recs, customs, lists (list_meta), then `[offset, size]` in `u16s` of the hash tables
  // krama_hash, map_hash, typing_hash, custom_hash (at 80..112), then 5 char tables (16 bytes
  // each: ascii u32, primary_block_id u32, primary_block u32, extra_blocks Ref): krama_chars,
  // map_chars, typing_chars, combined_chars, typing_combined_chars (at 112..192)
  scripts: 192,
  // key Ref, from_script_name Ref (a list of texts in `refs`), from_script_type u32 (0 none,
  // 1 brahmic, 2 other, 3 all), to_script_name Ref, to_script_type u32, check_in u32 (1 input,
  // 2 output), rules Ref (in `rules`)
  options: 28,
  // kind u32 (0 replace_prev_krama_keys, 1 direct_replace), use_replace u32 (0 none, 1 false,
  // 2 true), check_in u32 (0 none, 1 input, 2 output), prev Ref, following Ref, replace_with
  // Ref (lists in `i16s`), to_replace Ref (a list in `refs` of lists in `i16s`), replace_text Ref
  rules: 32
};

const LIST_KINDS = { anya: 1, vyanjana: 2, mAtrA: 3, svara: 4 } as const;

/** `v`, checked to fit a `u16` (a `DataView` would wrap it) */
function u16(v: number, what: string): number {
  if (!Number.isInteger(v) || v < 0 || v > 0xffff)
    throw new Error(`${what} does not fit a u16: ${v}`);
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
  extraBlocks: number;
};

class Writer {
  strs: number[] = [];
  strIndex = new Map<string, [number, number]>();
  i16s: number[] = [];
  u16s: number[] = [];
  /** equal 128-slot tables are stored once: their offsets in `u16s` */
  slotIndex = new Map<string, number>();
  refs: number[] = [];
  multiKramaIndex = new Map<string, number>();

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
    | 'blocks'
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
    blocks: [],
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
    const off = this.i16s.length;
    for (const v of items) {
      if (!Number.isInteger(v) || v < -32767 || v > 32767) throw new Error(`not an i16: ${v}`);
      this.i16s.push(v);
    }
    return ref(off, items.length);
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
    // one krama of -1..=254 inline (the readers' table of single kramas has 256 entries), any
    // other list in `refs`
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
  /** 128 `u16` slots, stored once */
  slots128(values: readonly number[]): number {
    const key = values.join(',');
    const known = this.slotIndex.get(key);
    if (known !== undefined) return known;
    const off = this.u16s.length;
    this.u16s.push(...values);
    this.slotIndex.set(key, off);
    return off;
  }
  record(section: keyof Writer['records']): DataView {
    const view = new DataView(new ArrayBuffer(ELEMENT_SIZE[section]));
    this.records[section].push(view);
    return view;
  }

  /**
   * text -> first index, as a hash table in `u16s`: `[off, len]`.
   * When `multiOnly` is true, single-codepoint texts are omitted (they hit `CharTable`).
   */
  hashTable(texts: readonly string[], multiOnly: boolean): [number, number] {
    if (texts.length >= EMPTY_U16 - 1) throw new Error('too many texts for u16 slots');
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
    const off = this.u16s.length;
    this.u16s.push(...slots);
    return [off, size];
  }

  /**
   * codepoint -> value `u16` (first entry wins), in the layout `CharIndexTable` reads:
   * ASCII 128 slots, most-populated non-ASCII block as `primaryBlock`, remaining in `extraBlocks`.
   */
  charTableFromEntries(entries: Iterable<[number, number]>): CharTableEncoded {
    const ascii: number[] = Array.from({ length: 128 }, () => EMPTY_U16);
    const blocks: { id: number; values: number[]; population: number }[] = [];
    for (const [cp, val] of entries) {
      if (val < 0 || val >= EMPTY_U16) throw new Error(`charTable value out of range: ${val}`);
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
      block.population++;
      if (block.values[cp & 127] === EMPTY_U16) block.values[cp & 127] = val;
    }
    // Most populated block first (stable: equal ones keep insertion order)
    const sorted = blocks
      .map((b, i) => ({ b, i }))
      .sort((x, y) => y.b.population - x.b.population || x.i - y.i);
    const asciiOff = this.slots128(ascii);
    const emptyBlock = this.slots128(Array.from({ length: 128 }, () => EMPTY_U16));
    let primaryBlockId = NO_BLOCK_U32;
    let primaryBlock = emptyBlock;
    let extraStart = 0;
    if (sorted.length > 0) {
      primaryBlockId = sorted[0].b.id;
      primaryBlock = this.slots128(sorted[0].b.values);
      extraStart = 1;
    }
    const extraBlocksOff = this.records.blocks.length;
    for (let i = extraStart; i < sorted.length; i++) {
      const b = sorted[i].b;
      const view = this.record('blocks');
      view.setUint32(0, b.id, true);
      view.setUint32(4, this.slots128(b.values), true);
    }
    const extraCount = sorted.length - extraStart;
    return {
      ascii: asciiOff,
      primaryBlockId,
      primaryBlock,
      extraBlocks: extraCount > 0 ? ref(extraBlocksOff, extraCount) : NONE_REF
    };
  }

  charTable(texts: readonly string[]): CharTableEncoded {
    const entries: [number, number][] = [];
    texts.forEach((text, i) => {
      const cp = singleCodepoint(text);
      if (cp !== null) entries.push([cp, i]);
    });
    return this.charTableFromEntries(entries);
  }

  /** Write an `OverflowRec` for `rest` (`trans_buf[2..]`), returning its global record index */
  overflowRec(rest: readonly [number, number][]): number {
    const idx = this.records.ov_recs.length;
    const v = this.record('ov_recs');
    if (rest.length <= 4) {
      const off = this.ov_chars.length;
      for (const [ch, target] of rest) {
        this.ov_chars.push(ch);
        this.ov_targets.push(u16(target, 'an overflow target'));
      }
      v.setUint32(0, off, true);
      v.setUint32(4, rest.length, true);
      v.setUint32(8, 0, true);
      v.setUint32(12, 0, true); // bit 31 = 0 (linear slice)
    } else {
      const ct = this.charTableFromEntries(rest);
      if ((ct.extraBlocks & OVERFLOW_TABLE_FLAG) !== 0)
        throw new Error('overflow extraBlocks Ref collides with table flag');
      v.setUint32(0, ct.ascii, true);
      v.setUint32(4, ct.primaryBlockId, true);
      v.setUint32(8, ct.primaryBlock, true);
      v.setUint32(12, (ct.extraBlocks | OVERFLOW_TABLE_FLAG) >>> 0, true);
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
  view.setUint32(at + 12, ct.extraBlocks, true);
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
  ovBase: number
): [number, number] {
  const off = w.records.compact_maps.length;
  const mapLookup = firstIndexMap(entries.map(([t]) => t));

  for (const [text, map] of entries) {
    const [to, tl] = w.strParts(text);
    w.map_text_off.push(to);
    w.map_text_len.push(tl);
    w.map_krama.push(w.encodeMapKrama(map.krama));

    const charLen = [...text].length;
    if (charLen > 63) throw new Error(`map key too long for 6-bit char_len: ${text}`);
    const hasNext = map.next != null && map.next.length > 0;
    const krama = map.krama;
    const singleKrama = krama != null && krama.length === 1 && krama[0] >= 0 ? krama[0] : -1;
    let kramaKind = 0; // 0=None, 1=HasOutput, 2=PrefixOnly
    if (krama != null) {
      if (krama.some((k) => k !== -1)) kramaKind = 1;
      else if (krama.includes(-1)) kramaKind = 2;
    }
    const fallbackKramaIdx = kramaKind === 0 ? (kramaLookup.get(text) ?? -1) : -1;

    const transBuf: [number, number][] = [];
    for (const nextS of map.next ?? []) {
      const ch = singleCodepoint(nextS);
      if (ch !== null) {
        const nextIdx = mapLookup.get(text + nextS);
        if (nextIdx !== undefined) transBuf.push([ch, nextIdx]);
      }
    }

    const t0Char = transBuf.length > 0 ? transBuf[0][0] : NO_CHAR_U32;
    const t0Target = transBuf.length > 0 ? transBuf[0][1] : 0;
    const t1Char = transBuf.length > 1 ? transBuf[1][0] : NO_CHAR_U32;
    const t1Target = transBuf.length > 1 ? transBuf[1][1] : 0;
    const overflowIdx = transBuf.length > 2 ? w.overflowRec(transBuf.slice(2)) - ovBase : EMPTY_U16;
    if (overflowIdx >= EMPTY_U16 && transBuf.length > 2)
      throw new Error('overflow_idx does not fit in u16');

    let flags = (charLen << 2) & 0xfc;
    if (hasNext) flags |= COMPACT_FLAG_HAS_NEXT;
    if (transBuf.length > 0) flags |= COMPACT_FLAG_HAS_TRANS;

    const v = w.record('compact_maps');
    v.setUint32(0, t0Char, true);
    v.setUint32(4, t1Char, true);
    v.setUint16(8, u16(t0Target, 't0_target'), true);
    v.setUint16(10, u16(t1Target, 't1_target'), true);
    v.setUint16(12, overflowIdx, true);
    v.setInt16(14, singleKrama, true);
    v.setInt16(16, map.fallback_list_ref ?? -1, true);
    v.setInt16(18, fallbackKramaIdx, true);
    v.setInt16(20, 'custom_back_ref' in map ? (map.custom_back_ref ?? -1) : -1, true);
    v.setUint8(22, kramaKind);
    v.setUint8(23, flags);
  }
  return [off, entries.length];
}

function combinedCharEntries(
  mapTexts: readonly string[],
  kramaTexts: readonly string[]
): [number, number][] {
  const entries: [number, number][] = [];
  for (const ch of ALWAYS_SKIP_CHARS) entries.push([ch.codePointAt(0)!, SKIP_CHAR_TAG]);
  // map indexes below 0x8000, krama indexes tagged with DIRECT_KRAMA_FLAG below 0x7ffe (so
  // neither is EMPTY_U16 or SKIP_CHAR_TAG)
  if (mapTexts.length > 0x8000 || kramaTexts.length > 0x7ffe)
    throw new Error('too many entries for a combined char table');
  mapTexts.forEach((t, i) => {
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

/** script record (192 bytes):
 * 0 name Ref, 4 id u32, 8 kind u32 (1 brahmic 2 other), 12 schwa_property u32,
 * 16 halant Ref, 20 nuqta Ref, 24 schwa_character Ref, 28 dead_consonant_sign i32 (-1 none),
 * 32 kramas Table, 40 maps Table, 48 typing_maps Table, 56 ov_recs Table, 64 customs Table, 72 lists Table,
 * 80 krama_hash Table, 88 map_hash Table, 96 typing_hash Table, 104 custom_hash Table,
 * 112 krama_chars CharTableRec (16B), 128 map_chars (16B), 144 typing_chars (16B),
 * 160 combined_chars (16B), 176 typing_combined_chars (16B) */
function writeScript(
  w: Writer,
  data: OutputScriptData,
  normalKramaTexts: readonly string[],
  normalKramaLookup: Map<string, number>
) {
  const listsOff = w.records.list_meta.length;
  const listMetas: { kind: number; matraIdx: number }[] = [];
  for (const item of data.list) {
    const kind = LIST_KINDS[item.type as keyof typeof LIST_KINDS];
    const matraIdx =
      'mAtrA_krama_ref' in item && item.mAtrA_krama_ref.length > 0 ? item.mAtrA_krama_ref[0] : -1;
    listMetas.push({ kind, matraIdx });
    const lv = w.record('list_meta');
    lv.setUint8(0, kind);
    lv.setUint8(1, 0);
    lv.setInt16(2, matraIdx, true);
  }

  const halantStr = data.script_type === 'brahmic' ? data.halant : null;
  const nuqtaStr = data.script_type === 'brahmic' ? (data.nuqta ?? null) : null;

  const kramasOff = w.records.krama_meta.length;
  for (const [text, listRef] of data.krama_text_arr) {
    const [to, tl] = w.strParts(text);
    const lm = listRef != null && listRef >= 0 ? listMetas[listRef] : undefined;
    let flags = 0;
    if (halantStr !== null && text === halantStr) flags |= KRAMA_FLAG_HALANT;
    if (nuqtaStr !== null && text === nuqtaStr) flags |= KRAMA_FLAG_NUQTA;
    const kv = w.record('krama_meta');
    kv.setUint16(0, to, true);
    kv.setUint8(2, tl);
    kv.setUint8(3, lm ? lm.kind : 0);
    kv.setInt16(4, lm ? lm.matraIdx : -1, true);
    kv.setUint16(6, flags, true);
  }

  const kramaTexts = data.krama_text_arr.map(([t]) => t);
  const mapTexts = data.text_to_krama_map.map(([t]) => t);
  const typingTexts = data.typing_text_to_krama_map.map(([t]) => t);
  const customTexts = data.custom_script_chars_arr.map(([t]) => t);
  const kramaLookup = firstIndexMap(kramaTexts);

  const ovBase = w.records.ov_recs.length;
  const maps = writeMaps(w, data.text_to_krama_map, kramaLookup, ovBase);
  const typingMaps = writeMaps(w, data.typing_text_to_krama_map, normalKramaLookup, ovBase);
  const ovCount = w.records.ov_recs.length - ovBase;

  const customsOff = w.records.customs.length;
  for (const [text, listRef, backRef] of data.custom_script_chars_arr) {
    const cv = w.record('customs');
    setRef(cv, 0, w.str(text));
    cv.setInt16(4, optI16(listRef), true);
    cv.setInt16(6, optI16(backRef), true);
  }

  const v = w.record('scripts');
  setRef(v, 0, w.str(data.script_name));
  v.setUint32(4, data.script_id, true);
  v.setUint32(8, data.script_type === 'brahmic' ? 1 : 2, true);
  v.setUint32(12, data.script_type === 'brahmic' && data.schwa_property ? 1 : 0, true);
  setRef(v, 16, w.optStr(halantStr));
  setRef(v, 20, w.optStr(nuqtaStr));
  setRef(v, 24, w.optStr(data.script_type === 'other' ? data.schwa_character : null));
  v.setInt32(28, deadConsonantSignIndex(data), true);

  setTable(v, 32, [kramasOff, data.krama_text_arr.length]);
  setTable(v, 40, maps);
  setTable(v, 48, typingMaps);
  setTable(v, 56, [ovBase, ovCount]);
  setTable(v, 64, [customsOff, data.custom_script_chars_arr.length]);
  setTable(v, 72, [listsOff, data.list.length]);

  setTable(v, 80, w.hashTable(kramaTexts, true));
  setTable(v, 88, w.hashTable(mapTexts, true));
  setTable(v, 96, w.hashTable(typingTexts, true));
  setTable(v, 104, w.hashTable(customTexts, false));

  setCharTable(v, 112, w.charTable(kramaTexts));
  setCharTable(v, 128, w.charTable(mapTexts));
  setCharTable(v, 144, w.charTable(typingTexts));
  setCharTable(v, 160, w.charTableFromEntries(combinedCharEntries(mapTexts, kramaTexts)));
  setCharTable(v, 176, w.charTableFromEntries(combinedCharEntries(typingTexts, normalKramaTexts)));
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
    u16s: typed(w.u16s, 2, (v, i, x) => v.setUint16(i * 2, x, true)),
    refs: typed(w.refs, 4, (v, i, x) => setRef(v, i * 4, x)),
    krama_meta: viewsBytes(w.records.krama_meta, ELEMENT_SIZE.krama_meta),
    list_meta: viewsBytes(w.records.list_meta, ELEMENT_SIZE.list_meta),
    compact_maps: viewsBytes(w.records.compact_maps, ELEMENT_SIZE.compact_maps),
    map_text_off: typed(w.map_text_off, 2, (v, i, x) => v.setUint16(i * 2, x, true)),
    map_text_len: Uint8Array.from(w.map_text_len),
    map_krama: typed(w.map_krama, 2, (v, i, x) => v.setUint16(i * 2, x, true)),
    ov_recs: viewsBytes(w.records.ov_recs, ELEMENT_SIZE.ov_recs),
    ov_chars: typed(w.ov_chars, 4, (v, i, x) => v.setUint32(i * 4, x, true)),
    ov_targets: typed(w.ov_targets, 2, (v, i, x) => v.setUint16(i * 2, x, true)),
    customs: viewsBytes(w.records.customs, ELEMENT_SIZE.customs),
    blocks: viewsBytes(w.records.blocks, ELEMENT_SIZE.blocks),
    scripts: viewsBytes(w.records.scripts, ELEMENT_SIZE.scripts),
    options: viewsBytes(w.records.options, ELEMENT_SIZE.options),
    rules: viewsBytes(w.records.rules, ELEMENT_SIZE.rules)
  };

  const counts: Record<Section, number> = {
    strs: w.strs.length,
    i16s: w.i16s.length,
    u16s: w.u16s.length,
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
    blocks: w.records.blocks.length,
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
