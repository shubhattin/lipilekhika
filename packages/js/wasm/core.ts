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
import { buffer_of_memory, read_units, type NodeBuffer } from '../src/utils/utf16';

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

// The texts go through two buffers in the memory of the module, in UTF-16: the input is written to
// one of a size that is kept (up to `MAX_KEPT_UNITS`), the output is where the module put it.
const MIN_INPUT_UNITS = 2048;
const MAX_KEPT_UNITS = 32 * 1024;

let wasmMemory: WebAssembly.Memory | null = null;
/** Views of the memory, made again when it grew: its old buffer is detached then, and a view of it
 * has the length 0 (faster to ask than the `buffer` of the memory, which is a getter) */
let memoryUnits = new Uint16Array(0);
let memoryWords = new Uint32Array(0);
/** (where there is a `Buffer`) */
let memoryBuffer: NodeBuffer | null = null;
/** where the input goes, as an index in `memoryUnits` */
let inputStart = 0;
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
  if (memoryUnits.length !== 0) return;
  const { buffer } = wasmMemory!;
  memoryUnits = new Uint16Array(buffer);
  memoryWords = new Uint32Array(buffer);
  memoryBuffer = buffer_of_memory(buffer);
}

function transliterateOne(text: string, fromId: number, toId: number, optionsMask: number): string {
  const { length } = text;
  if (length === 0) return '';
  if (length > inputSize || (inputSize > MAX_KEPT_UNITS && length <= MAX_KEPT_UNITS)) {
    // (nothing is kept of the old buffer: `input_buffer` frees it and throws if the memory is full)
    inputSize = 0;
    const size = Math.max(MIN_INPUT_UNITS, length);
    inputStart = input_buffer(size) >>> 1;
    inputSize = size;
  }
  updateViews();
  if (memoryBuffer !== null) {
    memoryBuffer.write(text, inputStart * 2, 'utf16le');
  } else {
    const units = memoryUnits;
    const start = inputStart;
    for (let i = 0; i < length; i++) units[start + i] = text.charCodeAt(i);
  }
  const outputLength = transliterate_buffer(length, fromId, toId, optionsMask) >>> 0;
  updateViews();
  const start = memoryWords[outputPtrIndex] >>> 1;
  return read_units(memoryUnits, memoryBuffer, start, start + outputLength);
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
