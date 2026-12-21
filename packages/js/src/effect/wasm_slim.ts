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
  'WasmNotInitializedError'
]);
const toWasmLoadError = (error: unknown) =>
  new WasmLoadError({ message: messageOf(error), cause: error });

/** A call succeeded: the module is initialized */
let initialized = false;
const markInitialized = Effect.sync(() => void (initialized = true));

/**
 * Initializes the WASM module from the `.wasm` file shipped as `lipilekhika/lipilekhika.wasm`,
 * like `initWasm` of `lipilekhika/wasm/slim` (the first source given is used, later calls give
 * the same initialization; a failed one can be retried).
 * @param wasm - A `WebAssembly.Module`, the bytes, a `Response`, or a URL to fetch (or a promise of one)
 * @returns Fails with a `WasmLoadError` when the module can not be loaded (or `wasm` is not a
 * source of one).
 */
export const initWasm = (wasm: WasmSource): Effect.Effect<void, WasmLoadError> =>
  attemptPromise(() => initWasmCore(wasm), toWasmLoadError).pipe(Effect.tap(markInitialized));

/**
 * WASM (Rust) based transliteration, after {@link initWasm}: transliterates `text` from `from`
 * to `to`.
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
> =>
  Effect.suspend(() =>
    initialized
      ? attemptPromise(() => transliterateWasmCore(text, from, to, options), toTransliterateError)
      : // until a call succeeded any other failure is of the initialization it waited for
        attemptPromise(
          () => transliterateWasmCore(text, from, to, options),
          (error) => toSlimTransliterateError(error) ?? toWasmLoadError(error)
        ).pipe(Effect.tap(markInitialized))
  );

const transliterateInitialized = <T extends TransliterateInput>(
  text: T,
  from: ScriptLangType,
  to: ScriptLangType,
  options?: TransliterationOptions
): Effect.Effect<TransliterateOutput<T>, TransliterateError> =>
  attemptPromise(() => transliterateWasmCore(text, from, to, options), toTransliterateError);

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
    Effect.as(initWasm(wasm), { transliterate: transliterateInitialized })
  );
