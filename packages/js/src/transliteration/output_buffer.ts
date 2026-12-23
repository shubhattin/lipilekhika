/**
 * The output of the running transliteration: UTF-16 units written into one array that every call
 * reuses, made into a string once at the end.
 *
 * Adding the pieces to a string (`out += piece`) makes the engine allocate a rope node per piece,
 * and walk all of them when the string is first read. (The calls are synchronous and never nested,
 * so one buffer is enough.)
 */

import { buffer_of_memory, read_units, type NodeBuffer } from '../utils/utf16';

/** Units that are free after every write: two short texts, or one krama (at most 8 units) */
export const ROOM = 32;
const INITIAL_SIZE = 2048;
/** A longer array is not kept after the call which needed it */
const MAX_KEPT_SIZE = 1 << 18;

export const output = {
  units: new Uint16Array(INITIAL_SIZE),
  /** Where the next unit goes */
  at: 0,
  /** Where each text written starts, only kept when there are custom rules (which replace the last
   * ones), else `null` */
  pieces: null as number[] | null
};

export function make_room(additional: number) {
  const { units, at } = output;
  if (at + additional <= units.length) return;
  output.units = new Uint16Array(Math.max(units.length * 2, at + additional));
  output.units.set(units.subarray(0, at));
}

export function put_text(text: string) {
  if (output.pieces !== null && text !== '') output.pieces.push(output.at);
  make_room(text.length + ROOM);
  const { units, at } = output;
  for (let i = 0; i < text.length; i++) units[at + i] = text.charCodeAt(i);
  output.at = at + text.length;
}

/** The text that was written last (only with `pieces`) */
export const last_piece = (): string =>
  String.fromCharCode(...output.units.subarray(output.pieces?.at(-1) ?? output.at, output.at));

let buffer: NodeBuffer | null = null;
/** the array `buffer` is a view of */
let buffer_of: Uint16Array | null = null;

/** The output from the unit `start` on */
export function output_text(start: number = 0): string {
  const { units, at: end } = output;
  switch (end - start) {
    case 0:
      return '';
    case 1:
      return String.fromCharCode(units[start]);
    case 2:
      return String.fromCharCode(units[start], units[start + 1]);
    case 3:
      return String.fromCharCode(units[start], units[start + 1], units[start + 2]);
  }
  if (buffer_of !== units) {
    buffer = buffer_of_memory(units.buffer);
    buffer_of = units;
  }
  const text = read_units(units, buffer, start, end);
  if (units.length > MAX_KEPT_SIZE) {
    output.units = new Uint16Array(INITIAL_SIZE);
    buffer = buffer_of = null;
  }
  return text;
}
