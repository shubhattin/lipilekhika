// `lipilekhika/wasm/slim`: nothing is embedded or imported, the caller gives the `.wasm` file
// (`lipilekhika/lipilekhika.wasm` in the package) to `initWasm`.
import init from './pkg/lipilekhika_wasm.js';
import { createWasmBackend } from './core';
import type { WasmSource } from '../src/wasm_api';
import { withCode } from '../src/utils/errors';

let source: WasmSource | null = null;

const backend = createWasmBackend(async () => {
  if (source === null) {
    throw withCode(
      new Error(
        "The WASM module is not initialized: call `initWasm(...)` from 'lipilekhika/wasm/slim' first."
      ),
      'ERR_LIPI_WASM_NOT_INITIALIZED'
    );
  }
  try {
    // a `WebAssembly.Module` is only instantiated (no compiling: works where compiling from bytes
    // is not allowed, Workers and Vercel Edge), bytes / `Response` / URL are compiled
    return await init({ module_or_path: asBytes(await source) });
  } catch (error) {
    // a failed source (eg. a 404 fetch) can be replaced by calling `initWasm` again
    source = null;
    throw error;
  }
});

/** `WebAssembly.instantiate` takes an `ArrayBuffer` or a typed array, not a `DataView` */
const asBytes = <T>(wasm: T) =>
  ArrayBuffer.isView(wasm) && !(wasm instanceof Uint8Array)
    ? new Uint8Array(wasm.buffer, wasm.byteOffset, wasm.byteLength)
    : wasm;

/**
 * A `WebAssembly.Module`, also one of another realm: in the Next.js edge sandbox the module
 * imported with `?module` comes from outside the sandbox, `instanceof` is `false` there
 */
const isWasmModule = (wasm: unknown) =>
  wasm instanceof WebAssembly.Module ||
  Object.prototype.toString.call(wasm) === '[object WebAssembly.Module]';

/** A `WasmSource`: a module, bytes, a `Response`, a URL, or a promise (checked when awaited) */
const isWasmSource = (wasm: unknown) =>
  typeof wasm === 'string' ||
  isWasmModule(wasm) ||
  wasm instanceof ArrayBuffer ||
  ArrayBuffer.isView(wasm) ||
  wasm instanceof URL ||
  // before `Response`: in Node.js its first access loads `undici` (~20 ms)
  typeof (wasm as PromiseLike<unknown> | null)?.then === 'function' ||
  (typeof Response !== 'undefined' && wasm instanceof Response);

export function initWasm(wasm: WasmSource): Promise<void> {
  if (!isWasmSource(wasm)) {
    return Promise.reject(
      withCode(
        new TypeError(
          'initWasm needs the WASM module: a WebAssembly.Module, its bytes, a Response or a URL ' +
            '(eg. of the file `lipilekhika/lipilekhika.wasm`), got ' +
            String(wasm)
        ),
        'ERR_LIPI_INVALID_WASM_SOURCE'
      )
    );
  }
  // the first source given is kept (the module is initialized once)
  source ??= wasm;
  return backend.preloadWasm();
}

export const transliterate = backend.transliterate;
export const transliterateSync = backend.transliterateSync;
export const isReady = backend.isReady;
export const preloadWasm = backend.preloadWasm;
