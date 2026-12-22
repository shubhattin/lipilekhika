/**
 * The output of the streaming fast paths: UTF-16 units written into one array that every call
 * reuses, made into a string once at the end.
 *
 * Adding the pieces to a string (`out += piece`) makes the engine allocate a rope node per piece,
 * and walk all of them when the string is first read. (The calls are synchronous and never nested,
 * so one buffer is enough.)
 */

import { buffer_of_memory, read_units, type NodeBuffer } from '../utils/utf16';

/** Units that are free at the start of a step: two short texts, or one krama (at most 8 units) */
export const ROOM = 32;
const INITIAL_SIZE = 2048;
/** A longer array is not kept after the call which needed it */
const MAX_KEPT_SIZE = 1 << 18;

export let out = new Uint16Array(INITIAL_SIZE);

/** Makes `out` longer (it is another array then), keeping the first `length` units */
export function grow_out(length: number, additional: number) {
  const next = new Uint16Array(Math.max(out.length * 2, length + additional));
  next.set(out.subarray(0, length));
  return (out = next);
}

/** Writes `text` to the start of `out`. Returns its length. */
export function load_out(text: string): number {
  if (text.length > out.length) grow_out(0, text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return text.length;
}

let buffer: NodeBuffer | null = null;
/** the array `buffer` is a view of */
let buffer_of: Uint16Array | null = null;

/** The units `start..end` of `out` as a string */
export function out_text(start: number, end: number): string {
  switch (end - start) {
    case 0:
      return '';
    case 1:
      return String.fromCharCode(out[start]);
    case 2:
      return String.fromCharCode(out[start], out[start + 1]);
    case 3:
      return String.fromCharCode(out[start], out[start + 1], out[start + 2]);
  }
  if (buffer_of !== out) {
    buffer = buffer_of_memory(out.buffer);
    buffer_of = out;
  }
  const text = read_units(out, buffer, start, end);
  if (out.length > MAX_KEPT_SIZE) {
    out = new Uint16Array(INITIAL_SIZE);
    buffer = buffer_of = null;
  }
  return text;
}
