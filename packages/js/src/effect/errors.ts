import { Data } from 'effect';

/** The mark of an error of loading the WASM module (`markWasmLoadFailure` of the package) */
const WASM_LOAD_FAILURE = Symbol.for('lipilekhika.wasmLoadFailure');

/** A script or language name which is not one of the supported ones (`ERR_LIPI_INVALID_SCRIPT`) */
export class InvalidScriptError extends Data.TaggedError('InvalidScriptError')<{
  /** The value given as the script / language */
  readonly script: unknown;
  readonly message: string;
}> {}

/** The text is not a string or an array of strings (`ERR_LIPI_INVALID_TEXT`) */
export class InvalidTextError extends Data.TaggedError('InvalidTextError')<{
  readonly message: string;
}> {}

/**
 * The custom transliteration options are not an object of option names to booleans
 * (`ERR_LIPI_INVALID_OPTIONS`)
 */
export class InvalidOptionsError extends Data.TaggedError('InvalidOptionsError')<{
  /** The option at fault: an unknown key, or a key whose value is not a boolean */
  readonly key: string | undefined;
  readonly message: string;
}> {}

/**
 * The WASM module could not be loaded: a failed fetch, a module which can not be compiled or
 * instantiated, or an `initWasm` source which is not a WASM module, its bytes, a `Response` or a
 * URL (`ERR_LIPI_INVALID_WASM_SOURCE`). `cause` is the error thrown.
 */
export class WasmLoadError extends Data.TaggedError('WasmLoadError')<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/**
 * `transliterate_wasm` of `lipilekhika/effect/wasm/slim` before `initWasm`
 * (`ERR_LIPI_WASM_NOT_INITIALIZED`)
 */
export class WasmNotInitializedError extends Data.TaggedError('WasmNotInitializedError')<{
  readonly message: string;
}> {}

/** Why the native binding of `lipilekhika/node` could not be loaded */
export type NativeLoadFailureReason =
  /** no binary in the package for this platform (or it was not deployed) */
  | 'missing'
  /** the binary is there, loading it failed (eg. a libc mismatch) */
  | 'load-failed'
  /** no binary is built for this OS / CPU */
  | 'unsupported-platform'
  /** not Node.js, Bun or Deno */
  | 'unsupported-runtime'
  /** any other failure, see `cause` */
  | 'unknown';

/** The native binding of `lipilekhika/node` could not be loaded (`ERR_LIPI_NATIVE_LOAD`) */
export class NativeLoadError extends Data.TaggedError('NativeLoadError')<{
  readonly reason: NativeLoadFailureReason;
  /** The binary looked for (`lipilekhika/dist/native/<file>`, or `<ENV_VAR>=<path>`), if known */
  readonly binary: string | null;
  readonly message: string;
  readonly cause: unknown;
}> {}

/** The errors of an invalid argument to a transliteration */
export type TransliterateError = InvalidScriptError | InvalidTextError | InvalidOptionsError;

/** Every typed error of `lipilekhika/effect` */
export type LipiEffectError =
  | TransliterateError
  | WasmLoadError
  | WasmNotInitializedError
  | NativeLoadError;

type CodedError = {
  code?: unknown;
  message?: unknown;
  script?: unknown;
  key?: unknown;
  nativeLoadFailure?: { reason?: unknown; binary?: unknown } | null;
};

const NATIVE_REASONS: readonly NativeLoadFailureReason[] = [
  'missing',
  'load-failed',
  'unsupported-platform',
  'unsupported-runtime'
];

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A {@link NativeLoadError} of an error of loading the native binding */
const nativeLoadError = (error: object): NativeLoadError => {
  const failure = (error as CodedError).nativeLoadFailure;
  const reason = NATIVE_REASONS.find((r) => r === failure?.reason) ?? 'unknown';
  const binary = typeof failure?.binary === 'string' ? failure.binary : null;
  return new NativeLoadError({ reason, binary, message: messageOf(error), cause: error });
};

/**
 * The typed error of an error thrown by a `lipilekhika` function, from its `code`
 * (`ERR_LIPI_*`, see `LipiErrorCode`) or, for an error of loading the WASM module (a failed
 * fetch, a module which does not compile), its mark; `null` for any other value (not an error of an
 * invalid argument or of loading a module: a bug, a defect for Effect).
 *
 * The functions of `lipilekhika/effect` use it: an error with a code fails the `Effect` with its
 * typed error, any other is a defect.
 */
export function fromLipiError(error: unknown): LipiEffectError | null {
  if (typeof error !== 'object' || error === null) return null;
  const coded = error as CodedError;
  const message = messageOf(error);
  switch (coded.code) {
    case 'ERR_LIPI_INVALID_SCRIPT':
      return new InvalidScriptError({ script: coded.script, message });
    case 'ERR_LIPI_INVALID_TEXT':
      return new InvalidTextError({ message });
    case 'ERR_LIPI_INVALID_OPTIONS':
      return new InvalidOptionsError({
        key: typeof coded.key === 'string' ? coded.key : undefined,
        message
      });
    case 'ERR_LIPI_INVALID_WASM_SOURCE':
      return new WasmLoadError({ message, cause: error });
    case 'ERR_LIPI_WASM_NOT_INITIALIZED':
      return new WasmNotInitializedError({ message });
    case 'ERR_LIPI_NATIVE_LOAD':
      return nativeLoadError(error);
  }
  // an error of loading the WASM module, as thrown (it has no code of the package)
  if ((error as { [WASM_LOAD_FAILURE]?: unknown })[WASM_LOAD_FAILURE] === true) {
    return new WasmLoadError({ message, cause: error });
  }
  return null;
}
