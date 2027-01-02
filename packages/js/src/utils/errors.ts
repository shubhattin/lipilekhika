import { getNormalizedScriptName } from './lang_list/script_normalization';
import type { ScriptLangType } from '../types';

/**
 * The `code` of an error thrown by Lipi Lekhika for an invalid argument or a module which can not
 * be loaded, the same in every entry (`lipilekhika`, `/typing`, `/wasm`, `/wasm/slim`, `/node`):
 * - `ERR_LIPI_INVALID_SCRIPT`: not a script or language name (`error.script` is the value given)
 * - `ERR_LIPI_INVALID_TEXT`: the text is not a string or an array of strings
 * - `ERR_LIPI_INVALID_OPTIONS`: the custom options are not an object of option names to booleans
 *   (`error.key` is the option at fault, if one is)
 * - `ERR_LIPI_INVALID_WASM_SOURCE`: `initWasm` was not given a WASM module, its bytes, a
 *   `Response` or a URL
 * - `ERR_LIPI_WASM_NOT_INITIALIZED`: `transliterate_wasm` of `lipilekhika/wasm/slim` before
 *   `initWasm`
 * - `ERR_LIPI_NATIVE_LOAD`: the native binding of `lipilekhika/node` could not be loaded
 *
 * The error classes (`Error`, `TypeError`) and messages are the same as without the code.
 */
export type LipiErrorCode =
  | 'ERR_LIPI_INVALID_SCRIPT'
  | 'ERR_LIPI_INVALID_TEXT'
  | 'ERR_LIPI_INVALID_OPTIONS'
  | 'ERR_LIPI_INVALID_WASM_SOURCE'
  | 'ERR_LIPI_WASM_NOT_INITIALIZED'
  | 'ERR_LIPI_NATIVE_LOAD';

/**
 * Sets the `code` (and the details) of an error thrown by the package. Not enumerable: the error
 * equals (deep equality, eg. `toThrow(new TypeError(message))` of a test) one without them, as
 * before the codes.
 */
export function withCode<E extends Error, D extends Record<string, unknown>>(
  error: E,
  code: LipiErrorCode,
  details?: D
): E & { code: LipiErrorCode } & D {
  const define = (key: string, value: unknown) =>
    Object.defineProperty(error, key, { value, writable: true, configurable: true });
  define('code', code);
  if (details) for (const key of Object.keys(details)) define(key, details[key]);
  return error as E & { code: LipiErrorCode } & D;
}

/**
 * Marks an error of loading the WASM module (a failed fetch, a module which does not compile or
 * instantiate, a chunk which can not be imported): `lipilekhika/effect*` tell it from a bug by
 * it. A symbol, not a `code`: it is the error as thrown (eg. a `WebAssembly.CompileError`), which
 * can have a `code` of its own.
 */
export const WASM_LOAD_FAILURE = Symbol.for('lipilekhika.wasmLoadFailure');

/** Marks `error` as an error of loading the WASM module ({@link WASM_LOAD_FAILURE}) */
export function markWasmLoadFailure(error: unknown) {
  if (typeof error !== 'object' || error === null) return;
  try {
    Object.defineProperty(error, WASM_LOAD_FAILURE, { value: true, configurable: true });
  } catch {
    // a frozen object: not marked
  }
}

/** The `ERR_LIPI_INVALID_SCRIPT` error for `script` */
export const invalidScriptError = (script: unknown) =>
  withCode(new Error(`Invalid script name: ${String(script)}`), 'ERR_LIPI_INVALID_SCRIPT', {
    script
  });

/**
 * The normalized name of a script or language.
 * @throws `ERR_LIPI_INVALID_SCRIPT` if it is not one
 */
export function normalizeScriptOrThrow(script: ScriptLangType) {
  const normalized = getNormalizedScriptName(script);
  if (!normalized) throw invalidScriptError(script);
  return normalized;
}
