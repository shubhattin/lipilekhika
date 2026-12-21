// `lipilekhika/effect`: the pure JS API of `lipilekhika` as `Effect`s with typed errors, and the
// `Transliterator` service with its pure JS layer. Only this entry and the other
// `lipilekhika/effect/*` entries import `effect` (an optional peer dependency).
import { Context, Effect, Layer } from 'effect';
import {
  getAllOptions as getAllOptionsCore,
  getSchwaStatusForScript as getSchwaStatusForScriptCore,
  transliterate as transliterateCore,
  type ScriptLangType,
  type TransliterateInput,
  type TransliterateOutput,
  type TransliterationOptions
} from 'lipilekhika';
import { fromLipiError, type InvalidScriptError, type TransliterateError } from './errors';
import { attemptSync, onlyTags } from './internal';

export * from './errors';

// `effect` is an optional peer dependency of any version (`*`): a range (`^4`) would make npm
// refuse to install the package in a project with `effect` 3, also for one who never imports
// these entries. They need `effect` 4 (`Context.Service`), checked here.
if (typeof (Context as { Service?: unknown }).Service !== 'function') {
  throw new Error(
    'lipilekhika/effect needs effect 4 (`npm install effect@4`): the installed effect is older'
  );
}

/** The `Transliterator` service: transliteration with one of the engines (its layer) */
export interface TransliteratorShape {
  /**
   * Transliterates `text` from `from` to `to`.
   * @param text - `string | string[]` — text to transliterate (same options for all items in an array)
   * @param from - The script/language to transliterate from
   * @param to - The script/language to transliterate to
   * @param options - The custom transliteration options
   * @returns `string` or `string[]` — same shape as `text`
   */
  readonly transliterate: <T extends TransliterateInput>(
    text: T,
    from: ScriptLangType,
    to: ScriptLangType,
    options?: TransliterationOptions
  ) => Effect.Effect<TransliterateOutput<T>, TransliterateError>;
}

/**
 * Transliteration as a service, to choose the engine where the program is run (its layer):
 * - {@link PureJsLayer} (here): the pure JS engine, synchronous
 * - `WasmLayer` (`lipilekhika/effect/wasm`), `WasmSlimLayer` (`lipilekhika/effect/wasm/slim`):
 *   the WASM (Rust) engine
 * - `NodeLayer` (`lipilekhika/effect/node`): the native (Rust, N-API) engine of Node.js, Bun and
 *   Deno
 *
 * All of them give the same output.
 *
 * @example
 * ```ts
 * const program = Effect.gen(function* () {
 *   const transliterator = yield* Transliterator;
 *   return yield* transliterator.transliterate('namaste', 'Normal', 'Devanagari');
 * });
 * Effect.runSync(program.pipe(Effect.provide(PureJsLayer))); // 'नमस्ते'
 * ```
 */
export class Transliterator extends Context.Service<Transliterator, TransliteratorShape>()(
  'lipilekhika/Transliterator'
) {}

const toTransliterateError = onlyTags(fromLipiError, [
  'InvalidScriptError',
  'InvalidTextError',
  'InvalidOptionsError'
]);
const toInvalidScriptError = onlyTags(fromLipiError, ['InvalidScriptError']);

/**
 * Transliterates `text` from `from` to `to`, with the pure JS engine (synchronous: run it with
 * `Effect.runSync` too).
 * @param text - `string | string[]` — text to transliterate (same options for all items in an array)
 * @param from - The script/language to transliterate from
 * @param to - The script/language to transliterate to
 * @param options - The custom transliteration options
 * @returns `string` or `string[]` — same shape as `text`. Fails with an `InvalidScriptError`,
 * `InvalidTextError` or `InvalidOptionsError` for an invalid argument.
 */
export const transliterate = <T extends TransliterateInput>(
  text: T,
  from: ScriptLangType,
  to: ScriptLangType,
  options?: TransliterationOptions
): Effect.Effect<TransliterateOutput<T>, TransliterateError> =>
  attemptSync(() => transliterateCore(text, from, to, options), toTransliterateError);

/**
 * The custom options which have an effect on a transliteration from `from` to `to`.
 * @returns The option names. Fails with an `InvalidScriptError` for a name which is not a script
 * or language.
 */
export const getAllOptions = (
  from: ScriptLangType,
  to: ScriptLangType
): Effect.Effect<ReturnType<typeof getAllOptionsCore>, InvalidScriptError> =>
  attemptSync(() => getAllOptionsCore(from, to), toInvalidScriptError);

/**
 * The schwa deletion property of a script: whether the inherent vowel `a` (अ) is added to the
 * end of a consonant.
 * @returns `true` / `false` for a Brahmic script, `null` for the others. Fails with an
 * `InvalidScriptError` for a name which is not a script or language.
 */
export const getSchwaStatusForScript = (
  script: ScriptLangType
): Effect.Effect<boolean | null, InvalidScriptError> =>
  attemptSync(() => getSchwaStatusForScriptCore(script), toInvalidScriptError);

/** The {@link Transliterator} of the pure JS engine (needs no setup) */
export const PureJsLayer: Layer.Layer<Transliterator> = Layer.succeed(Transliterator, {
  transliterate
});
