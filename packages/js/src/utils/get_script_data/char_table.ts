const BLOCK_BITS = 7;
const BLOCK_SIZE = 1 << BLOCK_BITS;
const BLOCK_MASK = BLOCK_SIZE - 1;

/** Empty slot sentinel in `CharIndexTable`. */
export const CHAR_TABLE_EMPTY = 0xffff;

/**
 * Combined-table raw value encoding:
 * - `0 .. 0x7FFF`: `text_to_krama_map` index
 * - `0x8000 .. 0xFFFD`: direct `krama_text_arr` index | `DIRECT_KRAMA_FLAG`
 * - `0xFFFE`: passthrough skip character (`SKIP_CHAR_TAG`)
 * - `0xFFFF`: not present (`CHAR_TABLE_EMPTY`)
 */
export const DIRECT_KRAMA_FLAG = 0x8000;
export const SKIP_CHAR_TAG = 0xfffe;

/**
 * Dense `code point -> uint16` lookup.
 *
 * Each script's single-character keys live in ASCII plus a handful of 128-codepoint
 * Unicode blocks (its own block, shared Devanagari punctuation, Vedic marks, ...), so
 * a direct-indexed table per block replaces string creation + hashing with one or two
 * typed-array loads. The most-populated non-ASCII block is stored inline to avoid a
 * loop on the common Brahmic path; remaining blocks are ordered by population.
 *
 * Mirrors `CharIndexTable` in the rust and go packages.
 */
export class CharIndexTable {
  /** code points 0..127 */
  private readonly ascii: Uint16Array;
  /** most-populated non-ASCII block id (`cp >>> 7`), or `-1` if none */
  private readonly primary_block_id: number;
  /** 128-slot table for `primary_block_id`, or `null` if none */
  private readonly primary_block: Uint16Array | null;
  /** remaining block ids */
  private readonly extra_block_ids: Int32Array;
  /** 128-slot tables for `extra_block_ids` */
  private readonly extra_blocks: Uint16Array[];

  /** Builds the table keeping the first non-empty value seen for each code point. */
  constructor(entries: Iterable<readonly [cp: number, value: number]>) {
    const ascii = new Uint16Array(BLOCK_SIZE).fill(CHAR_TABLE_EMPTY);
    const blocks: { id: number; table: Uint16Array; count: number }[] = [];

    for (const [cp, value] of entries) {
      if (value < 0 || value >= CHAR_TABLE_EMPTY) {
        throw new Error('CharIndexTable value must fit in u16');
      }
      let table: Uint16Array;
      if (cp < BLOCK_SIZE) {
        table = ascii;
      } else {
        const block_id = cp >>> BLOCK_BITS;
        let block = blocks.find((b) => b.id === block_id);
        if (!block) {
          block = {
            id: block_id,
            table: new Uint16Array(BLOCK_SIZE).fill(CHAR_TABLE_EMPTY),
            count: 0
          };
          blocks.push(block);
        }
        block.count++;
        table = block.table;
      }
      const slot = cp & BLOCK_MASK;
      if (table[slot] === CHAR_TABLE_EMPTY) table[slot] = value;
    }

    blocks.sort((a, b) => b.count - a.count);
    this.ascii = ascii;
    if (blocks.length > 0) {
      this.primary_block_id = blocks[0].id;
      this.primary_block = blocks[0].table;
      const extra_count = blocks.length - 1;
      const extra_ids = new Int32Array(extra_count);
      const extra_tables: Uint16Array[] = Array.from({ length: extra_count });
      for (let i = 0; i < extra_count; i++) {
        extra_ids[i] = blocks[i + 1].id;
        extra_tables[i] = blocks[i + 1].table;
      }
      this.extra_block_ids = extra_ids;
      this.extra_blocks = extra_tables;
    } else {
      this.primary_block_id = -1;
      this.primary_block = null;
      this.extra_block_ids = new Int32Array(0);
      this.extra_blocks = [];
    }
  }

  /** Builds the table from the single code point keys of `keys` (multi code point keys are skipped) */
  static from_keys(keys: readonly string[]): CharIndexTable {
    const entries: [number, number][] = [];
    for (let i = 0; i < keys.length; i++) {
      const cp = single_code_point(keys[i]);
      if (cp !== -1) entries.push([cp, i]);
    }
    return new CharIndexTable(entries);
  }

  /** @returns the raw stored uint16 for `cp`, or `CHAR_TABLE_EMPTY` (`0xffff`) if absent */
  getRaw(cp: number): number {
    if (cp < BLOCK_SIZE) {
      return this.ascii[cp];
    }
    const block_id = cp >>> BLOCK_BITS;
    if (block_id === this.primary_block_id) {
      return this.primary_block![cp & BLOCK_MASK];
    }
    const extra_ids = this.extra_block_ids;
    for (let i = 0; i < extra_ids.length; i++) {
      if (extra_ids[i] === block_id) {
        return this.extra_blocks[i][cp & BLOCK_MASK];
      }
    }
    return CHAR_TABLE_EMPTY;
  }

  /** @returns the index for the code point or `-1` if not present */
  get(cp: number): number {
    const v = this.getRaw(cp);
    return v === CHAR_TABLE_EMPTY ? -1 : v;
  }
}

/** @returns the code point if `text` is exactly one code point, otherwise `-1` */
export const single_code_point = (text: string): number => {
  if (text.length === 0 || text.length > 2) return -1;
  const cp = text.codePointAt(0)!;
  return text.length === (cp > 0xffff ? 2 : 1) ? cp : -1;
};
