// `lipilekhika/effect/node`: `transliterate_node` of `lipilekhika/node` (the native Rust engine,
// N-API) as an `Effect`, and the `Transliterator` layer of it. The N-API typing context has no
// Effect version.
import { Effect, Layer } from 'effect';
import type {
  ScriptLangType,
  TransliterateInput,
  TransliterateOutput,
  TransliterationOptions
} from 'lipilekhika';
import {
  fromLipiError,
  NativeLoadError,
  Transliterator,
  type TransliterateError
} from 'lipilekhika/effect';
import {
  preloadNode as preloadNodeCore,
  transliterate_node as transliterateNodeCore
} from 'lipilekhika/node';
import { attemptPromise, messageOf, onlyTags } from './internal';

const toTransliterateError = onlyTags(fromLipiError, [
  'InvalidScriptError',
  'InvalidTextError',
  'InvalidOptionsError'
]);
const toNodeError = onlyTags(fromLipiError, [
  'InvalidScriptError',
  'InvalidTextError',
  'InvalidOptionsError',
  'NativeLoadError'
]);
const toNativeLoadError = (error: unknown): NativeLoadError => {
  const mapped = fromLipiError(error);
  return mapped?._tag === 'NativeLoadError'
    ? mapped
    : new NativeLoadError({
        reason: 'unknown',
        binary: null,
        message: messageOf(error),
        cause: error
      });
};

/** The binding was loaded (by this entry): a call does not need to load it first */
let loaded = false;

/**
 * Loads the native binding, like `preloadNode` of `lipilekhika/node`. With the JS fallback on
 * (`setNativeFallback('js')` / `LIPILEKHIKA_NATIVE_FALLBACK=js`) it succeeds when the binding can
 * not be loaded, and the pure JS engine is used.
 * @returns Fails with a `NativeLoadError` when the binding can not be loaded.
 */
export const preloadNode: Effect.Effect<void, NativeLoadError> = Effect.suspend(() =>
  loaded
    ? Effect.void
    : attemptPromise(() => preloadNodeCore(), toNativeLoadError).pipe(
        Effect.tap(() => Effect.sync(() => void (loaded = true)))
      )
);

const transliterateLoaded = <T extends TransliterateInput>(
  text: T,
  from: ScriptLangType,
  to: ScriptLangType,
  options?: TransliterationOptions
): Effect.Effect<TransliterateOutput<T>, TransliterateError> =>
  attemptPromise(() => transliterateNodeCore(text, from, to, options), toTransliterateError);

/**
 * Node.js native (Rust, N-API) based transliteration: transliterates `text` from `from` to `to`,
 * loading the binding first if it is not loaded (see {@link preloadNode}).
 * @param text - `string | string[]` — text to transliterate (same options for all items in an array)
 * @param from - The script/language to transliterate from
 * @param to - The script/language to transliterate to
 * @param options - The custom transliteration options
 * @returns `string` or `string[]` — same shape as `text`. Fails with an `InvalidScriptError`,
 * `InvalidTextError` or `InvalidOptionsError` for an invalid argument, a `NativeLoadError` when
 * the binding can not be loaded (and the JS fallback is off).
 */
export const transliterate_node = <T extends TransliterateInput>(
  text: T,
  from: ScriptLangType,
  to: ScriptLangType,
  options?: TransliterationOptions
): Effect.Effect<TransliterateOutput<T>, TransliterateError | NativeLoadError> =>
  Effect.flatMap(preloadNode, () =>
    // a `NativeLoadError` also after the load: the JS fallback was turned off after it was used
    attemptPromise(() => transliterateNodeCore(text, from, to, options), toNodeError)
  );

/**
 * The `Transliterator` of the native (Rust, N-API) engine: the binding is loaded when the layer
 * is built (failing with a `NativeLoadError`, unless the JS fallback is on), its `transliterate`
 * fails only for an invalid argument.
 */
export const NodeLayer: Layer.Layer<Transliterator, NativeLoadError> = Layer.effect(
  Transliterator,
  Effect.as(preloadNode, { transliterate: transliterateLoaded })
);
