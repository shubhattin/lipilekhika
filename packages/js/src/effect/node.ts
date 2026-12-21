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
  transliterate,
  Transliterator,
  type TransliterateError
} from 'lipilekhika/effect';
import {
  isNativeAvailable as isNativeAvailableCore,
  preloadNode as preloadNodeCore,
  setNativeFallback,
  transliterate_node as transliterateNodeCore,
  type NativeFallback
} from 'lipilekhika/node';
import { attemptPromise, messageOf, onlyTags } from './internal';

export { setNativeFallback, type NativeFallback };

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

/**
 * Loads the native binding, like `preloadNode` of `lipilekhika/node`. With the JS fallback on
 * ({@link setNativeFallback} / `LIPILEKHIKA_NATIVE_FALLBACK=js`) it succeeds when the binding can
 * not be loaded, and the pure JS engine is used.
 * @returns Fails with a `NativeLoadError` when the binding can not be loaded.
 */
export const preloadNode: Effect.Effect<void, NativeLoadError> = attemptPromise(
  () => preloadNodeCore(),
  toNativeLoadError
);

/**
 * Whether the native binding can be loaded (loads it), like `isNativeAvailable` of
 * `lipilekhika/node`: never fails.
 */
export const isNativeAvailable: Effect.Effect<boolean> = Effect.promise(() =>
  isNativeAvailableCore()
);

/**
 * Node.js native (Rust, N-API) based transliteration: transliterates `text` from `from` to `to`,
 * loading the binding first if it is not loaded (the arguments are checked before, and nothing is
 * loaded when `from` and `to` are the same script).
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
  attemptPromise(() => transliterateNodeCore(text, from, to, options), toNodeError);

/**
 * The `Transliterator` of the native (Rust, N-API) engine: the binding is loaded when the layer
 * is built (failing with a `NativeLoadError`), its `transliterate` fails only for an invalid
 * argument. With the JS fallback on and no binding, the layer is the pure JS engine (chosen when
 * it is built: turning the fallback off later does not change it).
 */
export const NodeLayer: Layer.Layer<Transliterator, NativeLoadError> = Layer.effect(
  Transliterator,
  Effect.gen(function* () {
    yield* preloadNode;
    if (!(yield* isNativeAvailable)) return { transliterate };
    return {
      transliterate: (text, from, to, options) =>
        attemptPromise(() => transliterateNodeCore(text, from, to, options), toTransliterateError)
    };
  })
);
