// Shared by every WASM binding (base64, `.wasm` module import, manual init):
// the calls into the wasm-bindgen glue once the module is initialized.
import {
  input_buffer,
  output_address,
  transliterate as transliterate_buffer,
  type InitOutput
} from './pkg/lipilekhika_wasm.js';
import custom_options_json from '../src/custom_options.json';
import type { TransliterationOptions, TransliterateInput, TransliterateOutput } from '../src/types';
import { script_list_obj } from '../src/utils/lang_list';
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

// The texts go through two buffers in the memory of the module: the input is written to one of a
// size that is kept (up to `MAX_KEPT_BYTES`), the output is where the module put it.
const MIN_INPUT_BYTES = 4096;
const MAX_KEPT_BYTES = 64 * 1024;
/** Texts longer than this are encoded first, to not reserve 3 bytes per UTF-16 unit for them */
const MAX_LENGTH_ENCODED_IN_PLACE = 1 << 25;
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
/** Views of the memory, made again when it grew (its old buffer is detached then) */
let memoryBytes = new Uint8Array(0);
let memoryWords = new Uint32Array(0);
let inputView = memoryBytes;
let inputPtr = 0;
let inputSize = 0;
/** where the address of the output is, as an index in `memoryWords` */
let outputPtrIndex = 0;
let wasmReady = false;

function captureWasmExports(output: InitOutput): void {
  if (wasmMemory !== null) return;
  wasmMemory = output.memory;
  outputPtrIndex = output_address() >>> 2;
}

function updateViews(): void {
  const { buffer } = wasmMemory!;
  if (memoryBytes.buffer === buffer) return;
  memoryBytes = new Uint8Array(buffer);
  memoryWords = new Uint32Array(buffer);
  inputView = memoryBytes.subarray(inputPtr, inputPtr + inputSize);
}

function transliterateOne(text: string, fromId: number, toId: number, optionsMask: number): string {
  if (text.length === 0) return '';
  const encoded = text.length > MAX_LENGTH_ENCODED_IN_PLACE ? utf8Encoder.encode(text) : null;
  // a UTF-16 unit is at most 3 bytes of UTF-8
  const maxBytes = encoded ? encoded.length : text.length * 3;
  if (maxBytes > inputSize || (inputSize > MAX_KEPT_BYTES && maxBytes <= MAX_KEPT_BYTES)) {
    // (nothing is kept of the old buffer: `input_buffer` frees it and throws if the memory is full)
    inputSize = 0;
    memoryBytes = new Uint8Array(0);
    const size = Math.max(MIN_INPUT_BYTES, maxBytes);
    inputPtr = input_buffer(size) >>> 0;
    inputSize = size;
  }
  updateViews();
  let written = maxBytes;
  if (encoded) inputView.set(encoded);
  else written = utf8Encoder.encodeInto(text, inputView).written;
  const length = transliterate_buffer(written, fromId, toId, optionsMask) >>> 0;
  updateViews();
  const ptr = memoryWords[outputPtrIndex];
  return decodeUtf8(memoryBytes.subarray(ptr, ptr + length));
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
  return text.map((item) =>
    transliterateOne(item, fromId, toId, optionsMask)
  ) as TransliterateOutput<T>;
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
export function createWasmBackend(init: () => Promise<InitOutput>): WasmBackend {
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
