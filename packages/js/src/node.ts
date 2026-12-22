import { script_list_obj } from './utils/lang_list';
import { normalizeScriptOrThrow } from './utils/errors';
import {
  getNativeLoadFailure,
  loadNativeBinding,
  NATIVE_DEPLOY_DOCS_URL,
  readEnv,
  type NativeModule
} from './native_binding';
import type { CustomOptionType } from './transliteration/transliterate';
import { validate_trans_options } from './utils/validate_trans_options';
import { validate_text } from './utils/validate_input';
import type { ScriptLangType, TransliterateInput, TransliterateOutput } from './types';
import type { TypingContextOptions, TypingDiff } from './typing';
import { checkBooleanOption, resolveTypingContextOptions } from './utils/typing_options';
export type { LipiErrorCode } from './utils/errors';

type NativeTypingContext = InstanceType<NativeModule['NativeTypingContext']>;

/**
 * Where the native typing contexts write the diff of a key (it is read right after the call, so one
 * is enough): the deleted count, the context length, the length of the text and its UTF-16 units. A
 * longer text is returned by the call.
 *
 * (Of an `ArrayBuffer` of its own: the engines may keep a small typed array on their heap, where it
 * can move.)
 */
const DIFF_BUFFER = new Uint32Array(new ArrayBuffer(7 * 4));

const RESOLVED_VOID: Promise<void> = Promise.resolve();
let loadedNativeMod: NativeModule | null = null;
let nativeModulePromise: Promise<NativeModule> | null = null;
const loadNativeModule = () => {
  if (!nativeModulePromise) {
    const mod = loadNativeBinding();
    loadedNativeMod = mod;
    nativeModulePromise = Promise.resolve(mod);
  }
  return nativeModulePromise;
};

/**
 * What `transliterate_node` does when the native binding can not be loaded (eg. a deployment
 * without the binary, an unsupported platform):
 * - `'none'` (default): it throws
 * - `'js'`: it uses the pure JS engine (`transliterate` from `lipilekhika`, same output, slower),
 *   with one `console.warn` per process
 */
export type NativeFallback = 'none' | 'js';

/** The env var that sets the fallback (`LIPILEKHIKA_NATIVE_FALLBACK=js`), see {@link setNativeFallback} */
const FALLBACK_ENV_VAR = 'LIPILEKHIKA_NATIVE_FALLBACK';
let nativeFallback: NativeFallback | null = null;
/**
 * Set once the fallback warning was logged: on `globalThis`, so that it is logged once per process
 * even where both the ESM and the CommonJS build of the package are loaded
 */
const FALLBACK_WARNED = Symbol.for('lipilekhika.nativeFallbackWarned');

/**
 * Sets what `transliterate_node` (and `preloadNode`) do when the native binding can not be loaded.
 * Off by default (`'none'`: they throw), so that a missing binary fails loudly instead of being a
 * silent slowdown. Overrides the `LIPILEKHIKA_NATIVE_FALLBACK` env var (`js` / `none`).
 *
 * The N-API `createTypingContext` has no fallback: use the one from `lipilekhika/typing`.
 *
 * @param fallback - `'js'` to fall back to the pure JS engine, `'none'` to throw
 * @throws TypeError if the value is not `'js'` or `'none'`
 */
export function setNativeFallback(fallback: NativeFallback) {
  if (fallback !== 'js' && fallback !== 'none') {
    throw new TypeError(`Invalid native fallback: ${String(fallback)}, expected 'js' or 'none'`);
  }
  nativeFallback = fallback;
}

function getNativeFallback(): NativeFallback {
  if (nativeFallback !== null) return nativeFallback;
  return readEnv(FALLBACK_ENV_VAR)?.trim().toLowerCase() === 'js' ? 'js' : 'none';
}

/** The one-time warning when the fallback is used: what failed (the binary), and where the fix is */
function fallbackWarning(error: unknown): string {
  const failure = getNativeLoadFailure(error);
  const what =
    failure?.reason === 'missing'
      ? `native binary not found: ${failure.binary}`
      : failure?.reason === 'load-failed'
        ? `native binary failed to load: ${failure.binary}`
        : failure?.reason === 'unsupported-platform'
          ? `no native binary for this platform (${failure.binary})`
          : failure?.reason === 'unsupported-runtime'
            ? 'native binaries need Node.js, Bun or Deno'
            : `native binding failed: ${error instanceof Error ? error.message : String(error)}`;
  return (
    `lipilekhika: ${what}\n` +
    `  transliterate_node uses the slower JS engine (the JS fallback is on). ` +
    `Fix: ${NATIVE_DEPLOY_DOCS_URL}`
  );
}

/** The native binding could not be loaded and the JS fallback was used */
let fellBack = false;
/** The pure JS `transliterate` of the fallback, imported on first use */
let jsTransliterate: typeof import('./index_main').transliterate | null = null;

/**
 * The native module, or `null` when it can not be loaded and the JS fallback is on (warned once).
 * @throws the load error when the fallback is off
 */
async function loadNativeOrFallback(): Promise<NativeModule | null> {
  // the load failed before and the fallback is still on: not tried again on every call (it reads
  // the file system, synchronously)
  if (fellBack && getNativeFallback() === 'js') return null;
  try {
    return await loadNativeModule();
  } catch (error) {
    if (getNativeFallback() !== 'js') throw error;
    fellBack = true;
    const flags = globalThis as { [FALLBACK_WARNED]?: boolean };
    if (!flags[FALLBACK_WARNED]) {
      flags[FALLBACK_WARNED] = true;
      console.warn(fallbackWarning(error));
    }
    return null;
  }
}

/**
 * Loads the native binding. With the JS fallback on ({@link setNativeFallback}) it does not throw
 * when the binding can not be loaded.
 */
export async function preloadNode() {
  await loadNativeOrFallback();
}

/**
 * Whether the native binding can be loaded (loads it). Never throws, and does not warn: eg. to
 * check a deployment, or to choose the engine yourself.
 */
export async function isNativeAvailable(): Promise<boolean> {
  try {
    await loadNativeModule();
    return true;
  } catch {
    return false;
  }
}

/** The text of the diff in {@link DIFF_BUFFER} */
function diffText(): string {
  const { fromCharCode } = String;
  const length = DIFF_BUFFER[2];
  if (length === 0) return '';
  let text = fromCharCode(DIFF_BUFFER[3]);
  for (let i = 1; i < length; i++) text += fromCharCode(DIFF_BUFFER[3 + i]);
  return text;
}

/**
 * Creates a stateful isolated context for character-by-character input typing,
 * backed by the native Node N-API binding.
 *
 * This mirrors the public API of `createTypingContext` from `lipilekhika/typing`, with one
 * difference: the native binding is loaded asynchronously the first time, so await `ready`
 * before the first `takeKeyInput` (the pure JS context is ready as soon as it is created, its
 * `ready` is deprecated). `takeKeyInput` is synchronous.
 *
 * @param typing_lang - The script/language to type in
 * @param options - The options for the typing context
 * @returns A closed-over context object with the same methods as the TS typing version
 */
export function createTypingContext(typing_lang: ScriptLangType, options?: TypingContextOptions) {
  const normalized_typing_lang = normalizeScriptOrThrow(typing_lang);

  const resolved_options = resolveTypingContextOptions(options);
  let use_native_numerals = resolved_options.use_native_numerals;
  let include_inherent_vowel = resolved_options.include_inherent_vowel;
  let native_ctx: NativeTypingContext | null = null;
  let should_clear_on_ready = false;
  /** Why the native binding could not be loaded (eg. no binary for this platform) */
  let load_error: unknown = null;
  /** `take_key` of the native module and the id it has for this context */
  let takeKey: NativeModule['takeKey'] | null = null;
  let context_id = 0;
  const createContext = (nativeMod: NativeModule) => {
    const context = new nativeMod.NativeTypingContext(
      normalized_typing_lang,
      {
        auto_context_clear_time_ms: resolved_options.auto_context_clear_time_ms,
        use_native_numerals,
        include_inherent_vowel
      },
      DIFF_BUFFER
    );
    context_id = context.id();
    takeKey = nativeMod.takeKey;
    return context;
  };

  let ready: Promise<void>;
  if (loadedNativeMod) {
    try {
      native_ctx = createContext(loadedNativeMod);
      ready = RESOLVED_VOID;
    } catch (error: unknown) {
      load_error = error;
      ready = Promise.reject(error);
      ready.catch(() => {});
    }
  } else {
    ready = (async () => {
      native_ctx = createContext(await loadNativeModule());

      if (should_clear_on_ready) {
        native_ctx.clear_context();
      }
    })();
    // `ready` rejects with the load error, but a context whose `ready` is never awaited must not end
    // the process with an unhandled rejection: the error is thrown by `takeKeyInput` instead
    ready.catch((error: unknown) => {
      load_error = error;
    });
  }

  const throwNotReady = (): never => {
    if (load_error !== null) throw load_error;
    throw new Error('Typing context not ready. Await `ctx.ready` before calling takeKeyInput.');
  };

  return {
    ready,
    clearContext: () => {
      if (native_ctx) {
        native_ctx.clear_context();
      } else {
        should_clear_on_ready = true;
      }
    },
    takeKeyInput: (key: string): TypingDiff => {
      if (!takeKey) return throwNotReady();
      const len = key.length;
      let cp: number;
      if (len === 0) {
        cp = 0xffffffff;
      } else {
        const c0 = key.charCodeAt(0);
        if ((c0 & 0xf800) !== 0xd800) {
          cp = c0;
        } else if (c0 <= 0xdbff && len >= 2) {
          const c1 = key.charCodeAt(1);
          cp = (c1 & 0xfc00) === 0xdc00 ? ((c0 - 0xd800) << 10) + (c1 - 0xdc00) + 0x10000 : 0xfffd;
        } else {
          cp = 0xfffd;
        }
      }
      const text = takeKey(context_id, cp);
      return {
        to_delete_chars_count: DIFF_BUFFER[0],
        diff_add_text: text ?? diffText(),
        context_length: DIFF_BUFFER[1]
      };
    },
    /** @throws TypeError if the value is not a boolean */
    updateUseNativeNumerals: (useNativeNumerals: boolean) => {
      checkBooleanOption('useNativeNumerals', useNativeNumerals, false);
      use_native_numerals = useNativeNumerals;
      native_ctx?.update_use_native_numerals(use_native_numerals);
    },
    /** @throws TypeError if the value is not a boolean */
    updateIncludeInherentVowel: (includeInherentVowel: boolean) => {
      checkBooleanOption('includeInherentVowel', includeInherentVowel, false);
      include_inherent_vowel = includeInherentVowel;
      native_ctx?.update_include_inherent_vowel(include_inherent_vowel);
    },
    getUseNativeNumerals: () => native_ctx?.get_use_native_numerals() ?? use_native_numerals,
    getIncludeInherentVowel: () =>
      native_ctx?.get_include_inherent_vowel() ?? include_inherent_vowel,
    getNormalizedScript: () => native_ctx?.get_normalized_script() ?? normalized_typing_lang
  };
}

/**
 * Node.js native(Rust + N-API) based transliteration.
 *
 * Throws when the native binding can not be loaded, unless the JS fallback is on
 * ({@link setNativeFallback} / `LIPILEKHIKA_NATIVE_FALLBACK=js`).
 *
 * Transliterates `text` from `from` to `to`.
 * @param text - `string | string[]` — text to transliterate (same options for all items in an array)
 * @param from - The script/language to transliterate from
 * @param to - The script/language to transliterate to
 * @param trans_options - The custom transliteration options to use for the transliteration
 * @returns `string` or `string[]` — same shape as `text`
 */
export async function transliterate_node<T extends TransliterateInput>(
  text: T,
  from: ScriptLangType,
  to: ScriptLangType,
  trans_options_?: CustomOptionType
): Promise<TransliterateOutput<T>> {
  validate_text(text);
  const trans_options = validate_trans_options(trans_options_);
  const normalized_from = normalizeScriptOrThrow(from);
  const normalized_to = normalizeScriptOrThrow(to);

  if (normalized_from === normalized_to) {
    return (typeof text === 'string' ? text : [...text]) as TransliterateOutput<T>;
  }

  const nativeMod = loadedNativeMod ?? (await loadNativeOrFallback());
  if (!nativeMod) {
    // loaded only when used: the pure JS engine and its embedded script data are not part of
    // what `lipilekhika/node` loads (or a bundler / file tracer pulls in) otherwise. The pure JS
    // `transliterate` itself is synchronous.
    jsTransliterate ??= (await import('./index_main')).transliterate;
    return jsTransliterate(text, normalized_from, normalized_to, trans_options);
  }

  const fromId = script_list_obj[normalized_from];
  const toId = script_list_obj[normalized_to];

  if (typeof text === 'string') {
    if (trans_options === undefined) {
      return nativeMod.transliterateByIdPlain(text, fromId, toId) as TransliterateOutput<T>;
    }
    return nativeMod.transliterateById(text, fromId, toId, trans_options) as TransliterateOutput<T>;
  }

  if (text.length === 0) {
    return [] as unknown as TransliterateOutput<T>;
  }
  if (text.length === 1) {
    const out =
      trans_options === undefined
        ? nativeMod.transliterateByIdPlain(text[0], fromId, toId)
        : nativeMod.transliterateById(text[0], fromId, toId, trans_options);
    return [out] as TransliterateOutput<T>;
  }
  return nativeMod.transliterateManyById(
    text,
    fromId,
    toId,
    trans_options
  ) as TransliterateOutput<T>;
}
