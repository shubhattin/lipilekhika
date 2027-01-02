// `lipilekhika/effect/wasm`: `transliterate_wasm` of `lipilekhika/wasm` as an `Effect`, and the
// `Transliterator` layer of it. `lipilekhika/wasm` is imported by its package name, so that the
// export condition of the runtime (Workers, Vercel Edge, browsers, Node.js) picks its build.
import { Effect, Layer } from 'effect';
import type {
  ScriptLangType,
  TransliterateInput,
  TransliterateOutput,
  TransliterationOptions
} from 'lipilekhika';
import {
  fromLipiError,
  Transliterator,
  WasmLoadError,
  type TransliterateError
} from 'lipilekhika/effect';
import {
  preloadWasm as preloadWasmCore,
  transliterate_wasm as transliterateWasmCore
} from 'lipilekhika/wasm';
import { attemptPromise, messageOf, onlyTags } from './internal';

const toTransliterateError = onlyTags(fromLipiError, [
  'InvalidScriptError',
  'InvalidTextError',
  'InvalidOptionsError'
]);
const toWasmTransliterateError = onlyTags(fromLipiError, [
  'InvalidScriptError',
  'InvalidTextError',
  'InvalidOptionsError',
  'WasmLoadError'
]);

/**
 * Loads the WASM module (the best way for the runtime, like `preloadWasm` of
 * `lipilekhika/wasm`). Loaded once: a later one succeeds at once. A failed load can be retried.
 * @returns Fails with a `WasmLoadError` when the module can not be loaded.
 */
export const preloadWasm: Effect.Effect<void, WasmLoadError> = attemptPromise(
  () => preloadWasmCore(),
  (error) => new WasmLoadError({ message: messageOf(error), cause: error })
);

/**
 * WASM (Rust) based transliteration: transliterates `text` from `from` to `to`, loading the WASM
 * module first if it is not loaded (the arguments are checked before, and nothing is loaded when
 * `from` and `to` are the same script).
 * @param text - `string | string[]` — text to transliterate (same options for all items in an array)
 * @param from - The script/language to transliterate from
 * @param to - The script/language to transliterate to
 * @param options - The custom transliteration options
 * @returns `string` or `string[]` — same shape as `text`. Fails with an `InvalidScriptError`,
 * `InvalidTextError` or `InvalidOptionsError` for an invalid argument, a `WasmLoadError` when the
 * module can not be loaded.
 */
export const transliterate_wasm = <T extends TransliterateInput>(
  text: T,
  from: ScriptLangType,
  to: ScriptLangType,
  options?: TransliterationOptions
): Effect.Effect<TransliterateOutput<T>, TransliterateError | WasmLoadError> =>
  attemptPromise(() => transliterateWasmCore(text, from, to, options), toWasmTransliterateError);

/**
 * The `Transliterator` of the WASM (Rust) engine: the module is loaded when the layer is built
 * (failing with a `WasmLoadError`), its `transliterate` fails only for an invalid argument.
 */
export const WasmLayer: Layer.Layer<Transliterator, WasmLoadError> = Layer.effect(
  Transliterator,
  Effect.as(preloadWasm, {
    transliterate: (text, from, to, options) =>
      attemptPromise(() => transliterateWasmCore(text, from, to, options), toTransliterateError)
  })
);
