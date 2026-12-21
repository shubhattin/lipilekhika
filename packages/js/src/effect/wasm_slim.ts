// `lipilekhika/effect/wasm/slim`: `lipilekhika/wasm/slim` as `Effect`s (the `.wasm` file is given
// to `initWasm`, nothing is embedded), and the `Transliterator` layer of it.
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
  type TransliterateError,
  type WasmNotInitializedError
} from 'lipilekhika/effect';
import {
  initWasm as initWasmCore,
  transliterate_wasm as transliterateWasmCore,
  type WasmSource
} from 'lipilekhika/wasm/slim';
import { attemptPromise, messageOf, onlyTags } from './internal';

export type { WasmSource };

const toTransliterateError = onlyTags(fromLipiError, [
  'InvalidScriptError',
  'InvalidTextError',
  'InvalidOptionsError'
]);
const toSlimTransliterateError = onlyTags(fromLipiError, [
  'InvalidScriptError',
  'InvalidTextError',
  'InvalidOptionsError',
  'WasmNotInitializedError',
  'WasmLoadError'
]);

/**
 * Initializes the WASM module from the `.wasm` file shipped as `lipilekhika/lipilekhika.wasm`,
 * like `initWasm` of `lipilekhika/wasm/slim` (the first source given is used, later calls give
 * the same initialization; a failed one can be retried).
 * @param wasm - A `WebAssembly.Module`, the bytes, a `Response`, or a URL to fetch (or a promise of one)
 * @returns Fails with a `WasmLoadError` when the module can not be loaded (or `wasm` is not a
 * source of one).
 */
export const initWasm = (wasm: WasmSource): Effect.Effect<void, WasmLoadError> =>
  attemptPromise(
    () => initWasmCore(wasm),
    (error) => new WasmLoadError({ message: messageOf(error), cause: error })
  );

/**
 * WASM (Rust) based transliteration, after {@link initWasm} (of this entry: see the note on
 * CommonJS in the docs): transliterates `text` from `from` to `to`.
 * @param text - `string | string[]` — text to transliterate (same options for all items in an array)
 * @param from - The script/language to transliterate from
 * @param to - The script/language to transliterate to
 * @param options - The custom transliteration options
 * @returns `string` or `string[]` — same shape as `text`. Fails with an `InvalidScriptError`,
 * `InvalidTextError` or `InvalidOptionsError` for an invalid argument, a
 * `WasmNotInitializedError` before `initWasm`, a `WasmLoadError` when the initialization it waits
 * for (`initWasm` called, not yet done) fails.
 */
export const transliterate_wasm = <T extends TransliterateInput>(
  text: T,
  from: ScriptLangType,
  to: ScriptLangType,
  options?: TransliterationOptions
): Effect.Effect<
  TransliterateOutput<T>,
  TransliterateError | WasmNotInitializedError | WasmLoadError
> => attemptPromise(() => transliterateWasmCore(text, from, to, options), toSlimTransliterateError);

/**
 * The `Transliterator` of the WASM (Rust) engine, from the `.wasm` file given: the module is
 * initialized when the layer is built (failing with a `WasmLoadError`), its `transliterate` fails
 * only for an invalid argument.
 * @param wasm - A `WebAssembly.Module`, the bytes, a `Response`, or a URL to fetch (or a promise of one)
 *
 * @example
 * ```ts
 * import wasmUrl from 'lipilekhika/lipilekhika.wasm?url'; // Vite
 * program.pipe(Effect.provide(WasmSlimLayer(wasmUrl)));
 * ```
 */
export const WasmSlimLayer = (wasm: WasmSource): Layer.Layer<Transliterator, WasmLoadError> =>
  Layer.effect(
    Transliterator,
    Effect.as(initWasm(wasm), {
      transliterate: (text, from, to, options) =>
        attemptPromise(() => transliterateWasmCore(text, from, to, options), toTransliterateError)
    })
  );
