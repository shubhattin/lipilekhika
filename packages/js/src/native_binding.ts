import { existsSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
 * - ESM: `new URL('../native/', import.meta.url)` (a URL, made a path on first use)
 * - CommonJS: `require('node:path').join(__dirname, '..', 'native')`
 *
 * Both never throw as the module is loaded. Run from source (tests) it is `null`, the directories
 * are then found from {@link moduleUrl}.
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

let nativeBinding: NativeModule | null = null;

export function loadNativeBinding(): NativeModule {
  if (nativeBinding) {
    return nativeBinding;
  }

  const nativeBinaryPath = resolveNativeBinaryPath();
  if (!existsSync(nativeBinaryPath)) {
    throw new Error(
      `Missing native Lipilekhika binary at ${nativeBinaryPath}. ` +
        'The package may be incomplete, or a bundler may have omitted the native asset files ' +
        '(see "Bundlers and serverless" in the README: LIPILEKHIKA_NATIVE_LIBRARY_PATH, or the ' +
        "opt-in JS fallback, setNativeFallback('js'))."
    );
  }

  try {
    nativeBinding = createRequire(moduleUrl())(nativeBinaryPath) as NativeModule;
    return nativeBinding;
  } catch (cause) {
    throw new Error(`Failed to load native Lipilekhika binary from ${nativeBinaryPath}.`, {
      cause
    });
  }
}

function resolveNativeBinaryPath() {
  for (const envVarName of OVERRIDE_ENV_VARS) {
    const overridePath = process.env[envVarName];
    if (overridePath) {
      return overridePath;
    }
  }

  const nativeBinaryFileName = getNativeBinaryFileName();
  for (const nativeDir of getNativeDirCandidates()) {
    const nativeBinaryPath = path.join(nativeDir, nativeBinaryFileName);
    if (existsSync(nativeBinaryPath)) {
      return nativeBinaryPath;
    }
  }

  return path.join(getNativeDirCandidates()[0], nativeBinaryFileName);
}

function getNativeBinaryFileName(): string {
  const platform = process.platform as keyof typeof SUPPORTED_BINARY_FILES;
  const arch = process.arch;
  const platformBinaries = SUPPORTED_BINARY_FILES[platform];

  if (!platformBinaries) {
    throw new Error(
      `Unsupported platform for Lipilekhika native binding: ${process.platform}-${process.arch}. ` +
        `Supported targets: ${getSupportedTargetList()}.`
    );
  }

  const archEntry = (platformBinaries as Record<string, string | LinuxBinaryEntry>)[arch];

  if (!archEntry) {
    throw new Error(
      `Unsupported platform for Lipilekhika native binding: ${process.platform}-${process.arch}. ` +
        `Supported targets: ${getSupportedTargetList()}.`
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

function getNativeDirCandidates() {
  const currentDir = path.dirname(fileURLToPath(moduleUrl()));
  const packagedDir =
    PACKAGED_NATIVE_DIR === null
      ? path.join(currentDir, '..', 'native')
      : typeof PACKAGED_NATIVE_DIR === 'string'
        ? PACKAGED_NATIVE_DIR
        : fileURLToPath(PACKAGED_NATIVE_DIR);
  // `binding/pkg`: the binding built in the repo (`./get_bindings.sh`), for tests run from source
  return [packagedDir, path.join(currentDir, '..', 'binding', 'pkg')];
}
