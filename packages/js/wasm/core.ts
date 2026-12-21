// Shared by every WASM binding (base64, `.wasm` module import, manual init):
// the calls into the wasm-bindgen glue once the module is initialized.
import {
  transliterate_str,
  transliterate_many,
  wasm_in_buf,
  wasm_out_ptr_addr,
  wasm_transliterate_buf,
  type InitOutput
} from './pkg/lipilekhika_wasm.js';
import custom_options_json from '../src/custom_options.json';
import type { TransliterationOptions, TransliterateInput, TransliterateOutput } from '../src/types';
import { script_list_obj } from '../src/utils/lang_list';
import { to_well_formed } from '../src/utils/validate_input';
import { markWasmLoadFailure } from '../src/utils/errors';

/** Bitmask index for each custom option key, matching Rust's `CustomOptions::KEYS` order. */
const OPTION_KEYS = Object.keys(custom_options_json);
if (OPTION_KEYS.length > 31) {
  throw new Error(`Too many custom options for 31-bit JS bitmask: ${OPTION_KEYS.length}`);
}
const OPTION_BIT_BY_KEY: Record<string, number> = Object.fromEntries(
  OPTION_KEYS.map((key, index) => [key, 1 << index])
);

function encodeTransOptions(trans_options?: TransliterationOptions | null): number {
  if (trans_options == null) return 0;
  let mask = 0;
  for (const key in trans_options) {
    if (!Object.hasOwn(trans_options, key)) continue;
    const bit = OPTION_BIT_BY_KEY[key];
    if (bit === undefined) {
      throw new Error(`unknown trans_options key: ${key}`);
    }
    const value = trans_options[key as keyof TransliterationOptions];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new TypeError('trans_options value must be a boolean');
    }
    if (value) mask |= bit;
  }
  return mask;
}

/** What a binding gives to the public `transliterate_wasm` / `preloadWasm` wrappers. */
export type WasmBackend = {
  transliterate: <T extends TransliterateInput>(
    text: T,
    from: string,
    to: string,
    trans_options?: TransliterationOptions | null
  ) => Promise<TransliterateOutput<T>>;
  /** Synchronous fast path once the WASM module has finished initializing. */
  transliterateSync: <T extends TransliterateInput>(
    text: T,
    from: string,
    to: string,
    trans_options?: TransliterationOptions | null
  ) => TransliterateOutput<T>;
  isReady: () => boolean;
  preloadWasm: () => Promise<void>;
};

function scriptId(scriptName: string): number {
  const id = script_list_obj[scriptName as keyof typeof script_list_obj];
  if (id === undefined) {
    throw new Error(`Unknown script: ${scriptName}`);
  }
  return id;
}

const MAX_SCRATCH_BYTES = 64 * 1024;
const utf8Encoder = new TextEncoder();
let utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let decodedBytes = 0;

function decodeUtf8(bytes: Uint8Array): string {
  decodedBytes += bytes.length;
  if (decodedBytes >= MAX_SAFARI_DECODE_BYTES) {
    utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    decodedBytes = bytes.length;
  }
  return utf8Decoder.decode(bytes);
}

let wasmMemory: WebAssembly.Memory | null = null;
let cachedU8: Uint8Array | null = null;
let cachedU32: Uint32Array | null = null;
let cachedInView: Uint8Array | null = null;
let outPtrU32Index = 0;
let scratchInPtr = 0;
let scratchInCap = 0;
let wasmReady = false;

function captureWasmExports(output: InitOutput | void): void {
  if (wasmMemory !== null || !output || typeof output !== 'object' || !('memory' in output)) {
    return;
  }
  const mem = output.memory;
  if (mem && typeof mem === 'object' && 'buffer' in mem) {
    wasmMemory = mem;
    cachedU8 = null;
    cachedU32 = null;
    cachedInView = null;
    outPtrU32Index = wasm_out_ptr_addr() >>> 2;
    scratchInPtr = 0;
    scratchInCap = 0;
  }
}

function getMemU8(): Uint8Array {
  const buf = wasmMemory!.buffer;
  if (cachedU8 === null || cachedU8.buffer !== buf) {
    cachedU8 = new Uint8Array(buf);
    cachedU32 = new Uint32Array(buf);
    cachedInView =
      scratchInCap > 0 ? cachedU8.subarray(scratchInPtr, scratchInPtr + scratchInCap) : null;
  }
  return cachedU8;
}

/** UTF-8 byte length of a well-formed string without allocating a temporary `Uint8Array`. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < len &&
      (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00
    ) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Pack strings into one buffer + [start, end) UTF-8 byte offset pairs for a single WASM crossing. */
function packStrings(texts: readonly string[]): { joined: string; offsets: Uint32Array } {
  const offsets = new Uint32Array(texts.length * 2);
  let pos = 0;
  const parts: string[] = [];
  for (let i = 0; i < texts.length; i++) {
    // a lone surrogate becomes U+FFFD, as when a single string is passed to WASM. Otherwise a
    // piece ending in a high surrogate and the next one starting with a low one join into one
    // character, and the byte offsets of the pieces measured on their own are no longer char
    // boundaries.
    const t = to_well_formed(texts[i]);
    const byteLen = utf8ByteLength(t);
    offsets[i * 2] = pos;
    offsets[i * 2 + 1] = pos + byteLen;
    pos += byteLen;
    parts.push(t);
  }
  return { joined: parts.join(''), offsets };
}

function transliterateOne(text: string, fromId: number, toId: number, optionsMask: number): string {
  const len = text.length;
  if (len === 0) return '';
  const maxBytes = len * 3;
  if (wasmMemory === null || maxBytes > MAX_SCRATCH_BYTES) {
    return transliterate_str(text, fromId, toId, optionsMask);
  }
  if (maxBytes > scratchInCap) {
    const nextCap = Math.min(MAX_SCRATCH_BYTES, Math.max(4096, maxBytes));
    scratchInPtr = wasm_in_buf(nextCap) >>> 0;
    scratchInCap = nextCap;
    cachedInView = getMemU8().subarray(scratchInPtr, scratchInPtr + scratchInCap);
  } else if (cachedU8 === null || cachedU8.buffer !== wasmMemory.buffer) {
    getMemU8();
  }
  const written = utf8Encoder.encodeInto(text, cachedInView!).written;
  const outLen = wasm_transliterate_buf(written, fromId, toId, optionsMask) >>> 0;
  if (outLen === 0xffffffff) {
    return transliterate_str(text, fromId, toId, optionsMask);
  }
  if (outLen === 0) return '';
  const outMem = getMemU8();
  const outPtr = cachedU32![outPtrU32Index] >>> 0;
  return decodeUtf8(outMem.subarray(outPtr, outPtr + outLen));
}

function transliterateMany(
  texts: readonly string[],
  fromId: number,
  toId: number,
  optionsMask: number
): string[] {
  if (texts.length === 0) {
    return [];
  }
  if (texts.length === 1) {
    return [transliterateOne(texts[0], fromId, toId, optionsMask)];
  }

  const { joined, offsets } = packStrings(texts);
  return transliterate_many(joined, offsets, fromId, toId, optionsMask);
}

function transliterateSync<T extends TransliterateInput>(
  text: T,
  from: string,
  to: string,
  trans_options?: TransliterationOptions | null
): TransliterateOutput<T> {
  const fromId = scriptId(from);
  const toId = scriptId(to);
  const optionsMask = encodeTransOptions(trans_options);
  if (typeof text === 'string') {
    return transliterateOne(text, fromId, toId, optionsMask) as TransliterateOutput<T>;
  }
  return transliterateMany(text, fromId, toId, optionsMask) as TransliterateOutput<T>;
}

/**
 * Every entry (`lipilekhika`, `lipilekhika/wasm`, `lipilekhika/wasm/slim`) calls into the same
 * wasm-bindgen glue, which holds one instance: the first entry to load it loads it for all. This
 * is that load (in progress or done), so another entry waits for it instead of loading the module
 * a second time. If it failed, the next entry loads the module its own way.
 */
let sharedLoad: Promise<void> | null = null;

/**
 * Makes a binding from a function that initializes the glue (it is called once, on first use,
 * unless another entry has already loaded the module).
 */
export function createWasmBackend(
  init: () => Promise<InitOutput | void> | InitOutput | void
): WasmBackend {
  let initPromise: Promise<void> | null = null;
  const load = async () => {
    const pending = sharedLoad;
    if (pending) {
      try {
        await pending;
        return;
      } catch {
        // that entry could not load the module: load it this entry's way
      }
    }
    const own = Promise.resolve()
      .then(init)
      .then((output) => {
        captureWasmExports(output);
        wasmReady = true;
      });
    sharedLoad = own;
    try {
      await own;
    } catch (error) {
      if (sharedLoad === own) sharedLoad = null;
      markWasmLoadFailure(error);
      throw error;
    }
  };
  const initOnce = () => {
    if (!initPromise) {
      // Bun does not keep the event loop alive while `WebAssembly.instantiateStreaming` (used by
      // the glue's `init()`) is pending: with nothing else pending (eg. a script calling
      // `transliterate_wasm` from a function that is not top-level awaited) the process exited
      // silently with code 0 before the module was ready. Hold the loop open with a timer until
      // it is ready. (checked by `scripts/runtime_check.mjs`)
      // @ts-expect-error Bun is a runtime global when executed under Bun
      const keep_alive = typeof Bun !== 'undefined' ? setInterval(() => {}, 1 << 30) : null;
      initPromise = load()
        .catch((error: unknown) => {
          // let a later call try again (eg. a failed fetch of the `.wasm` file)
          initPromise = null;
          throw error;
        })
        .finally(() => {
          if (keep_alive !== null) clearInterval(keep_alive);
        });
    }
    return initPromise;
  };

  return {
    async transliterate<T extends TransliterateInput>(
      text: T,
      from: string,
      to: string,
      trans_options?: TransliterationOptions | null
    ): Promise<TransliterateOutput<T>> {
      if (!wasmReady) {
        await initOnce();
      }
      return transliterateSync(text, from, to, trans_options);
    },
    transliterateSync,
    isReady: () => wasmReady,
    preloadWasm: initOnce
  };
}
