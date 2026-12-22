/**
 * The output of the streaming fast paths: UTF-16 units written into one array that every call
 * reuses, made into a string once at the end.
 *
 * Adding the pieces to a string (`out += piece`) makes the engine allocate a rope node per piece,
 * and walk all of them when the string is first read. (The calls are synchronous and never nested,
 * so one buffer is enough.)
 */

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

type NodeBuffer = { toString(encoding: 'utf16le', start: number, end: number): string };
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
let buffer: NodeBuffer | null = null;
/** the array `buffer` is a view of */
let buffer_of: Uint16Array | null = null;
const decoder = is_little_endian && buffer_class === null ? get_decoder() : null;

/** From this length on `TextDecoder` is faster than `String.fromCharCode` */
const DECODER_MIN_LENGTH = 40;
/** Arguments of one `String.fromCharCode` call (they are pushed on the stack) */
const MAX_ARGUMENTS = 4096;

function read_text(start: number, end: number): string {
  if (buffer_class !== null) {
    if (buffer_of !== out) {
      buffer = buffer_class.from(out.buffer);
      buffer_of = out;
    }
    return buffer!.toString('utf16le', start * 2, end * 2);
  }
  if (decoder !== null && end - start >= DECODER_MIN_LENGTH)
    return decoder.decode(out.subarray(start, end));
  let text = '';
  for (let i = start; i < end; i += MAX_ARGUMENTS) {
    const units = out.subarray(i, Math.min(i + MAX_ARGUMENTS, end));
    text += String.fromCharCode.apply(null, units as unknown as number[]);
  }
  return text;
}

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
  const text = read_text(start, end);
  if (out.length > MAX_KEPT_SIZE) {
    out = new Uint16Array(INITIAL_SIZE);
    buffer = buffer_of = null;
  }
  return text;
}
