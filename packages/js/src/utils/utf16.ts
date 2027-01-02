/** Strings from UTF-16 units in memory (the output of the JS engine and of the WASM module) */

export type NodeBuffer = {
  toString(encoding: 'utf16le', start: number, end: number): string;
  write(text: string, offset: number, encoding: 'utf16le'): number;
};
type NodeBufferClass = {
  prototype: { ucs2Slice?: unknown };
  from(buffer: ArrayBufferLike): NodeBuffer;
};
/** `Buffer` of Node.js, Bun and Deno: the fastest way to a string. `ucs2Slice` tells it from a
 * polyfill, which is slow. (Read from `globalThis`: a bare `Buffer` makes browser bundlers inject
 * a polyfill.) */
const get_buffer_class = () => {
  const buffer_class = (globalThis as { Buffer?: NodeBufferClass }).Buffer;
  return typeof buffer_class?.prototype?.ucs2Slice === 'function' ? buffer_class : null;
};
const get_decoder = () => {
  try {
    // (`ignoreBOM`: a U+FEFF at the start is part of the text)
    return new TextDecoder('utf-16le', { ignoreBOM: true });
  } catch {
    return null; // no `TextDecoder` (React Native), or only for UTF-8
  }
};
/** (these read the units as little-endian) */
const is_little_endian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const buffer_class = is_little_endian ? get_buffer_class() : null;
const decoder = is_little_endian && buffer_class === null ? get_decoder() : null;

/** From this length on `TextDecoder` is faster than `String.fromCharCode` */
const DECODER_MIN_LENGTH = 40;
/** Arguments of one `String.fromCharCode` call (they are pushed on the stack) */
const MAX_ARGUMENTS = 4096;

/** A `Buffer` of all of `memory` for {@link read_units}, `null` where there is no `Buffer` */
export const buffer_of_memory = (memory: ArrayBufferLike) =>
  buffer_class && buffer_class.from(memory);

/**
 * The units `start..end` of `units` as a string
 *
 * - `buffer`: {@link buffer_of_memory} of its memory (`units` starts at the start of it)
 */
export function read_units(
  units: Uint16Array,
  buffer: NodeBuffer | null,
  start: number,
  end: number
): string {
  if (buffer !== null) return buffer.toString('utf16le', start * 2, end * 2);
  if (decoder !== null && end - start >= DECODER_MIN_LENGTH)
    return decoder.decode(units.subarray(start, end));
  let text = '';
  for (let i = start; i < end; i += MAX_ARGUMENTS) {
    const part = units.subarray(i, Math.min(i + MAX_ARGUMENTS, end));
    text += String.fromCharCode.apply(null, part as unknown as number[]);
  }
  return text;
}
