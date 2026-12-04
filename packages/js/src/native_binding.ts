import { existsSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { version as PACKAGE_VERSION } from '../package.json';

// this file is supposed to mirror binding/pkg/index.cjs
// so it needs to be in sync with the generated bindings from binding/src/lib.rs

type NativeTypingContextOptionsInput =
  | {
      auto_context_clear_time_ms?: number;
      use_native_numerals?: boolean;
      include_inherent_vowel?: boolean;
    }
  | null
  | undefined;

type TypingDiffOutput = {
  to_delete_chars_count: number;
  diff_add_text: string;
  context_length: number;
};

type NativeTypingContextInstance = {
  clear_context(): void;
  take_key_input(key: string): TypingDiffOutput;
  update_use_native_numerals(useNativeNumerals: boolean): void;
  update_include_inherent_vowel(includeInherentVowel: boolean): void;
  get_use_native_numerals(): boolean;
  get_include_inherent_vowel(): boolean;
  get_normalized_script(): string;
};

export type NativeModule = {
  NativeTypingContext: new (
    typingLang: string,
    options?: NativeTypingContextOptionsInput
  ) => NativeTypingContextInstance;
  transliterate: (
    text: string,
    from: string,
    to: string,
    transOptions?: Record<string, boolean> | null
  ) => string;
};

/**
 * URL of this module. The CommonJS build has no `import.meta` (the build writes `{}.url`, so it is
 * `undefined` there) but has `__filename`. Resolved on first use, so that importing the module
 * never throws.
 */
function moduleUrl(): string {
  const esmUrl: string | undefined = (import.meta as { url?: string }).url;
  if (esmUrl) return esmUrl;
  if (typeof __filename === 'string') return pathToFileURL(__filename).href;
  throw new Error('Lipilekhika native binding: can not tell where the module is loaded from.');
}

/**
 * `dist/native`, where the package ships the binaries. The build (`nativeDirPlugin` in
 * `vite.config.ts`) writes it per output format as a plain top-level expression that file tracers
 * (`@vercel/nft`, used by Vercel, Next.js, SvelteKit's adapter-vercel) can evaluate, so that they
 * copy the binaries into a deployment:
 * - ESM: `new URL(/* webpackIgnore: true *\/ /* turbopackIgnore: true *\/ '../native/',
 *   import.meta.url || 'file:///')`, a URL made a path on first use. The comments keep webpack and
 *   Turbopack from bundling the directory as an asset (the build failed), the base keeps it from
 *   throwing where a bundler writes the module as CommonJS (`import.meta` is then `{}`)
 * - CommonJS: `require('node:path').join(__dirname, '..', 'native')`
 *
 * Both never throw as the module is loaded. No condition around them: nft does not evaluate one.
 * Run from source (tests) it is `null`. When the package was bundled, the directory is wrong: the
 * other candidates (next to this module, {@link moduleUrl}) and the env vars are tried.
 */
const PACKAGED_NATIVE_DIR: string | URL | null = null;

const OVERRIDE_ENV_VARS = [
  'LIPILEKHIKA_NATIVE_LIBRARY_PATH',
  'NAPI_RS_NATIVE_LIBRARY_PATH'
] as const;

type LinuxBinaryEntry = { gnu: string; musl: string };

const SUPPORTED_BINARY_FILES = {
  linux: {
    x64: {
      gnu: 'index.linux-x64-gnu.node',
      musl: 'index.linux-x64-musl.node'
    },
    arm64: {
      gnu: 'index.linux-arm64-gnu.node',
      musl: 'index.linux-arm64-musl.node'
    }
  },
  android: {
    arm64: 'index.android-arm64.node'
  },
  darwin: {
    x64: 'index.darwin-x64.node',
    arm64: 'index.darwin-arm64.node'
  },
  win32: {
    x64: 'index.win32-x64-msvc.node',
    arm64: 'index.win32-arm64-msvc.node'
  }
} as const;

// --- Musl detection (mirrors the logic from NAPI-RS generated index.cjs) ---

function isMuslFromFilesystem(): boolean | null {
  try {
    return readFileSync('/usr/bin/ldd', 'utf-8').includes('musl');
  } catch {
    return null;
  }
}

function isMuslFromReport(): boolean | null {
  if (typeof process.report?.getReport !== 'function') {
    return null;
  }
  const report = process.report.getReport() as Record<string, unknown>;
  if (!report) {
    return null;
  }
  const header = report.header as Record<string, unknown> | undefined;
  if (header?.glibcVersionRuntime) {
    return false;
  }
  const sharedObjects = report.sharedObjects as string[] | undefined;
  if (Array.isArray(sharedObjects)) {
    if (sharedObjects.some((f) => f.includes('libc.musl-') || f.includes('ld-musl-'))) {
      return true;
    }
  }
  return false;
}

function isMuslFromChildProcess(): boolean {
  try {
    return execSync('ldd --version', { encoding: 'utf8' }).includes('musl');
  } catch {
    // If we can't determine, fall back to false (assume glibc)
    return false;
  }
}

function isMusl(): boolean {
  if (process.platform !== 'linux') {
    return false;
  }
  let result: boolean | null = isMuslFromFilesystem();
  if (result === null) {
    result = isMuslFromReport();
  }
  if (result === null) {
    result = isMuslFromChildProcess();
  }
  return result;
}

// --- End musl detection ---

/** Where the docs explain how to deploy the native binary (bundlers, serverless) */
export const NATIVE_DEPLOY_DOCS_URL =
  'https://lipilekhika.in/getting-started/javascript/#bundlers-and-serverless';

/**
 * An env var, `undefined` where there is no `process.env` (browsers, edge runtimes) or reading it
 * is not allowed (Deno without `--allow-env` throws)
 */
export function readEnv(name: string): string | undefined {
  try {
    return typeof process !== 'undefined' ? process.env?.[name] || undefined : undefined;
  } catch {
    return undefined;
  }
}

/** Why the native binding could not be loaded, short, for the one-time fallback warning */
export type NativeLoadFailure = {
  reason: 'missing' | 'load-failed' | 'unsupported-platform' | 'unsupported-runtime';
  /** The binary looked for: `lipilekhika/dist/native/<file>`, or `<ENV_VAR>=<path>` */
  binary: string | null;
};

/** An error of {@link loadNativeBinding}, with the {@link NativeLoadFailure} details */
function loadError(message: string, failure: NativeLoadFailure, cause?: unknown) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  return Object.assign(error, { nativeLoadFailure: failure });
}

/** The {@link NativeLoadFailure} of an error thrown by {@link loadNativeBinding}, if it is one */
export function getNativeLoadFailure(error: unknown): NativeLoadFailure | null {
  const failure = (error as { nativeLoadFailure?: NativeLoadFailure } | null)?.nativeLoadFailure;
  return failure ?? null;
}

let nativeBinding: NativeModule | null = null;

export function loadNativeBinding(): NativeModule {
  if (nativeBinding) {
    return nativeBinding;
  }

  if (typeof process === 'undefined' || typeof process.platform !== 'string') {
    throw loadError(
      'The native Lipilekhika binary needs Node.js, Bun or Deno (no `process` here). ' +
        "Use transliterate_wasm from 'lipilekhika/wasm', or opt in to the JS fallback: " +
        "setNativeFallback('js').",
      { reason: 'unsupported-runtime', binary: null }
    );
  }

  const { path: nativeBinaryPath, display } = resolveNativeBinaryPath();
  if (!existsSync(nativeBinaryPath)) {
    throw loadError(
      `Missing native Lipilekhika binary at ${nativeBinaryPath}. ` +
        'The package may be incomplete, or a bundler may have left out the native files. ' +
        `See ${NATIVE_DEPLOY_DOCS_URL} (LIPILEKHIKA_NATIVE_LIBRARY_PATH, or the opt-in JS ` +
        "fallback: setNativeFallback('js')).",
      { reason: 'missing', binary: display }
    );
  }

  try {
    nativeBinding = requireNativeBinary(nativeBinaryPath);
    return nativeBinding;
  } catch (cause) {
    throw loadError(
      `Failed to load native Lipilekhika binary from ${nativeBinaryPath}.`,
      { reason: 'load-failed', binary: display },
      cause
    );
  }
}

/**
 * Loads the `.node` file with `require`. Where there is no working `createRequire` it loads it as
 * Node's `require` does (`process.dlopen`): webpack replaces a `createRequire(...)` call that does
 * not take `import.meta.url` with `undefined`, so the package bundled by webpack could not load
 * the binary at all.
 */
function requireNativeBinary(nativeBinaryPath: string): NativeModule {
  let requireFromHere: NodeJS.Require | undefined;
  try {
    requireFromHere = createRequire(moduleUrl());
  } catch {
    // no module path, or no `createRequire` (bundled)
  }
  if (typeof requireFromHere === 'function') {
    return requireFromHere(nativeBinaryPath) as NativeModule;
  }
  const nativeModule = { exports: {} };
  process.dlopen(nativeModule, path.resolve(nativeBinaryPath));
  return nativeModule.exports as NativeModule;
}

/**
 * The binary to load (`path`), and how to name it in a short message (`display`): the package
 * location `lipilekhika/dist/native/<file>`, or the env var that set it
 */
function resolveNativeBinaryPath(): { path: string; display: string } {
  for (const envVarName of OVERRIDE_ENV_VARS) {
    const overridePath = readEnv(envVarName);
    if (overridePath) {
      return { path: overridePath, display: `${envVarName}=${overridePath}` };
    }
  }

  const nativeBinaryFileName = getNativeBinaryFileName();
  const display = `lipilekhika/dist/native/${nativeBinaryFileName}`;
  const nativeDirs = getNativeDirCandidates();
  // then the package installed where the app runs: a bundler that put this module into its output
  // can have written the build machine's path for it (webpack, eg. in a Next.js deployment, where
  // the binaries are traced into the deployment's `node_modules`)
  for (const nativeDir of [...nativeDirs, ...getInstalledNativeDirs()]) {
    const nativeBinaryPath = path.join(nativeDir, nativeBinaryFileName);
    if (existsSync(nativeBinaryPath)) {
      return { path: nativeBinaryPath, display };
    }
  }

  return {
    path:
      nativeDirs.length > 0
        ? path.join(nativeDirs[0], nativeBinaryFileName)
        : `dist/native/${nativeBinaryFileName} (the module path is unknown)`,
    display
  };
}

function getNativeBinaryFileName(): string {
  const platform = process.platform as keyof typeof SUPPORTED_BINARY_FILES;
  const arch = process.arch;
  const platformBinaries = SUPPORTED_BINARY_FILES[platform];

  if (!platformBinaries) {
    throw loadError(
      `Unsupported platform for Lipilekhika native binding: ${process.platform}-${process.arch}. ` +
        `Supported targets: ${getSupportedTargetList()}.`,
      { reason: 'unsupported-platform', binary: `${process.platform}-${process.arch}` }
    );
  }

  const archEntry = (platformBinaries as Record<string, string | LinuxBinaryEntry>)[arch];

  if (!archEntry) {
    throw loadError(
      `Unsupported platform for Lipilekhika native binding: ${process.platform}-${process.arch}. ` +
        `Supported targets: ${getSupportedTargetList()}.`,
      { reason: 'unsupported-platform', binary: `${process.platform}-${process.arch}` }
    );
  }

  // Linux has libc variants (gnu/musl)
  if (typeof archEntry === 'object' && 'gnu' in archEntry) {
    return isMusl() ? archEntry.musl : archEntry.gnu;
  }

  return archEntry;
}

function getSupportedTargetList() {
  return Object.entries(SUPPORTED_BINARY_FILES)
    .flatMap(([platform, arches]) => Object.keys(arches).map((arch) => `${platform}-${arch}`))
    .join(', ');
}

/**
 * `node_modules/lipilekhika/dist/native` in the working directory and every directory above it (as
 * Node.js finds a package), only where that package is this version: the binary of another version
 * may not match this code
 */
function getInstalledNativeDirs(): string[] {
  const dirs: string[] = [];
  let dir: string;
  try {
    dir = process.cwd();
  } catch {
    return dirs;
  }
  for (;;) {
    const packageDir = path.join(dir, 'node_modules', 'lipilekhika');
    try {
      const { version } = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
      if (version === PACKAGE_VERSION) dirs.push(path.join(packageDir, 'dist', 'native'));
    } catch {
      // not installed here
    }
    const parent = path.dirname(dir);
    if (parent === dir) return dirs;
    dir = parent;
  }
}

/**
 * The directories that may have the binary, in order. Each is skipped if it can not be worked out
 * (eg. the package bundled by a consumer: no `import.meta.url`, a `file:///` base on Windows).
 */
function getNativeDirCandidates(): string[] {
  const dirs: string[] = [];
  const add = (getDir: () => string) => {
    try {
      const dir = getDir();
      if (!dirs.includes(dir)) dirs.push(dir);
    } catch {
      // not known here, the other candidates are tried
    }
  };
  const packaged: string | URL | null = PACKAGED_NATIVE_DIR;
  if (packaged !== null) {
    add(() => (typeof packaged === 'string' ? packaged : fileURLToPath(packaged)));
  }
  const moduleDir = () => path.dirname(fileURLToPath(moduleUrl()));
  add(() => path.join(moduleDir(), '..', 'native'));
  // `binding/pkg`: the binding built in the repo (`./get_bindings.sh`), for tests run from source
  add(() => path.join(moduleDir(), '..', 'binding', 'pkg'));
  return dirs;
}
