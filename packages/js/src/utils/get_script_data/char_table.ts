const BLOCK_BITS = 7;
const BLOCK_SIZE = 1 << BLOCK_BITS;
const BLOCK_MASK = BLOCK_SIZE - 1;

/**
 * The values of a `CharIndexTable`:
 * - `0 .. 0x7FFF`: index in the texts of the map
 * - `0x8000 .. 0xFFFD`: index of a krama text | `DIRECT_KRAMA_FLAG`
 * - `0xFFFE`: a blank space or punctuation, copied as it is (`SKIP_CHAR_TAG`)
 * - `0xFFFF`: not present (`CHAR_TABLE_EMPTY`)
 */
export const DIRECT_KRAMA_FLAG = 0x8000;
export const SKIP_CHAR_TAG = 0xfffe;
const CHAR_TABLE_EMPTY = 0xffff;

const new_block = () => new Uint16Array(BLOCK_SIZE).fill(CHAR_TABLE_EMPTY);

/**
 * Dense `code point -> uint16` lookup.
 *
 * Each script's single-character keys live in ASCII plus a handful of 128-codepoint
 * Unicode blocks (its own block, shared Devanagari punctuation, Vedic marks, ...), so
 * a direct-indexed table per block replaces string creation + hashing with one or two
 * typed-array loads. The block of the script itself is checked first.
 *
 * Mirrors `CharIndexTable` in the rust and go packages.
 */
export class CharIndexTable {
  /** code points 0..127 */
  private readonly ascii = new_block();
  /** the block of the script (`cp >>> 7`), `0` if it has none */
  readonly main_block_id: number;
  private readonly main_block = new_block();
  private readonly other_block_ids: number[] = [];
  private readonly other_blocks: Uint16Array[] = [];

  constructor(main_block_id: number) {
    this.main_block_id = main_block_id;
  }

  /** Sets the value of the code point, the first one set is kept. (`-1`: does nothing) */
  add(cp: number, value: number) {
    if (cp < 0) return;
    const block_id = cp >>> BLOCK_BITS;
    let block = this.block(block_id);
    if (block === undefined) {
      block = new_block();
      this.other_block_ids.push(block_id);
      this.other_blocks.push(block);
    }
    if (block[cp & BLOCK_MASK] === CHAR_TABLE_EMPTY) block[cp & BLOCK_MASK] = value;
  }

  private block(block_id: number): Uint16Array | undefined {
    if (block_id === 0) return this.ascii;
    if (block_id === this.main_block_id) return this.main_block;
    return this.other_blocks[this.other_block_ids.indexOf(block_id)];
  }

  /** The value of the code point, `CHAR_TABLE_EMPTY` (`0xffff`) if it has none */
  get(cp: number): number {
    if (cp < BLOCK_SIZE) return this.ascii[cp];
    const block = this.block(cp >>> BLOCK_BITS);
    return block === undefined ? CHAR_TABLE_EMPTY : block[cp & BLOCK_MASK];
  }
}

/** The start of the character before `index` (a surrogate pair is two units) */
export const prev_index = (text: string, index: number): number =>
  index > 1 && text.codePointAt(index - 2)! > 0xffff ? index - 2 : index - 1;

/** The code point if `text` is exactly one, otherwise `-1` */
export const single_code_point = (text: string): number =>
  text !== '' && prev_index(text, text.length) === 0 ? text.codePointAt(0)! : -1;
