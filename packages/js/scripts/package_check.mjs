// Checks the package the way a user gets it: packs it (or takes a packed tarball), installs the
// tarball in a temp project and
// - loads every entry with `import` (ESM) and `require` (CommonJS) under Node and Bun, each entry
//   in its own process (the WASM entries share one wasm-bindgen instance, so a process that used
//   two of them would only ever check the first one's way of loading it): the pure JS, WASM and
//   N-API (native binary of this platform) transliteration and typing agree with the expected text.
//   The same under Deno (`deno run -A`, the `node_modules` npm installed), and `lipilekhika/node`
//   under Deno with no permissions: it loads, reports no native binding and the calls reject (no
//   crash), the JS fallback works
// - type-checks a consumer of every entry with TypeScript, as an ES module and as CommonJS
//   (`moduleResolution` `nodenext`) and for a bundler (`moduleResolution` `bundler`)
// - traces `lipilekhika/node` (`import` and `require`) with `@vercel/nft`, the file tracer of
//   Vercel, Next.js and SvelteKit's adapter-vercel: the native binary of this platform and every
//   other one in the package (all of them in a release build) must be in the traced files, or a
//   deployment made by those tools has no binary. And `lipilekhika/wasm/slim` given the path of
//   `lipilekhika/lipilekhika.wasm` (`import.meta.resolve`, `require.resolve`): the `.wasm` file
//   must be traced
// - `effect` (an optional peer dependency) stays out for one who does not use `lipilekhika/effect`:
//   it is not installed with the package, no file of the other entries (nor their types) imports
//   it, and they all work without it. Then it is installed (4.0.0, the lowest it supports; and 3, which it must not block)
//   and every `lipilekhika/effect*` entry runs (`import`, under every runtime) and type-checks
//
//   bun run build && bun run test:package
//   node scripts/package_check.mjs --tarball lipilekhika-1.1.0.tgz   (a tarball packed before)
//   node scripts/package_check.mjs --runtimes node                     (only Node)
//
// `--runtimes` defaults to `node,bun,deno`, skipping the ones not installed; the runtimes given
// with `--runtimes` must all be there
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TYPESCRIPT_VERSION = '5.9.3';
/**
 * installed in the consumer (the release checks run without the repo's dependencies): the exact
 * version of the repo's (a range would let a new release change the result of an unchanged commit)
 */
const NFT_VERSION = JSON.parse(
  readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')
).devDependencies['@vercel/nft'].replace(/^[\^~]/, '');
const IS_WINDOWS = process.platform === 'win32';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};

const TEXT = 'namaskAra';
const EXPECTED = 'नमस्कार';

/** The check of each entry (the module is `m`), the same code for `import` and `require` */
const ENTRIES = {
  lipilekhika: `
    // the pure JS API is synchronous (the script data is embedded)
    check('transliterate', m.transliterate(TEXT, 'Normal', 'Devanagari'));
    check('transliterate (array)', m.transliterate([TEXT], 'Normal', 'Devanagari')[0]);
    checkEq('getSchwaStatusForScript', m.getSchwaStatusForScript('Devanagari'), false);
    checkEq('getAllOptions', Array.isArray(m.getAllOptions('Normal', 'Devanagari')), true);
    check('transliterate_wasm', await m.transliterate_wasm(TEXT, 'Normal', 'Devanagari'));
    checkEq('transliterate_wasm (brahmi)', await m.transliterate_wasm('गङ्गा', 'Devanagari', 'Brahmi'), '𑀕𑀗𑁆𑀕𑀸');
    checkEq('transliterate_wasm (surrogate)', await m.transliterate_wasm('ka\\ud800kha', 'Normal', 'Devanagari'), 'क\\ufffdख');
    checkEq('transliterate_wasm (options)', await m.transliterate_wasm('गङ्गा', 'Devanagari', 'Gujarati', { 'brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra': true }), 'ગંગા');
    if (!m.SCRIPT_LIST.includes('Devanagari')) throw new Error('SCRIPT_LIST');
    for (const script of m.SCRIPT_LIST) m.transliterate(TEXT, 'Normal', script);`,
  'lipilekhika/node': `
    checkEq('isNativeAvailable', await m.isNativeAvailable(), true);
    checkEq('setNativeFallback', typeof m.setNativeFallback, 'function');
    await m.preloadNode();
    check('transliterate_node', await m.transliterate_node(TEXT, 'Normal', 'Devanagari'));
    checkEq('transliterate_node (ascii out)', await m.transliterate_node(EXPECTED, 'Devanagari', 'Normal'), TEXT);
    checkEq('transliterate_node (brahmi)', await m.transliterate_node('गङ्गा', 'Devanagari', 'Brahmi'), '𑀕𑀗𑁆𑀕𑀸');
    checkEq('transliterate_node (array)', (await m.transliterate_node([TEXT, 'ka\\ud800kha'], 'Normal', 'Devanagari')).join('|'), EXPECTED + '|क\\ufffdख');
    checkEq('transliterate_node (options)', await m.transliterate_node('गङ्गा', 'Devanagari', 'Gujarati', { 'brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra': true }), 'ગંગા');
    check('typing (N-API)', await type(m.createTypingContext));`,
  'lipilekhika/typing': `
    check('typing', await type(m.createTypingContext));
    check('typing (sync, no ready)', typeSync(m.createTypingContext('Devanagari')));
    checkEq('getScriptKramaData', Array.isArray(m.getScriptKramaData('Devanagari')), true);`,
  'lipilekhika/wasm': `
    check('transliterate_wasm', await m.transliterate_wasm(TEXT, 'Normal', 'Devanagari'));
    checkEq('transliterate_wasm (array)', (await m.transliterate_wasm([TEXT, 'गङ्गा'], 'Devanagari', 'Gujarati')).join('|'), TEXT + '|ગઙ્ગા');`,
  'lipilekhika/wasm/slim': `
    await m.initWasm(readFileSync(requireFromHere.resolve('lipilekhika/lipilekhika.wasm')));
    check('transliterate_wasm', await m.transliterate_wasm(TEXT, 'Normal', 'Devanagari'));`
};

/** The check of each `lipilekhika/effect*` entry (the module is `m`, `effect` is `E`), ESM only */
const EFFECT_ENTRIES = {
  'lipilekhika/effect': `
    check('transliterate', E.Effect.runSync(m.transliterate(TEXT, 'Normal', 'Devanagari')));
    checkEq('InvalidScriptError', E.Effect.runSync(m.transliterate(TEXT, 'Normal', 'x').pipe(
      E.Effect.catchTag('InvalidScriptError', (e) => E.Effect.succeed('caught ' + e.script)))), 'caught x');
    checkEq('getSchwaStatusForScript', E.Effect.runSync(m.getSchwaStatusForScript('Devanagari')), false);
    check('Transliterator (PureJsLayer)', E.Effect.runSync(useService(m.Transliterator).pipe(E.Effect.provide(m.PureJsLayer))));`,
  'lipilekhika/effect/typing': `
    checkEq('getScriptInputTexts', E.Effect.runSync(m.getScriptInputTexts('ITRANS')).includes('R^i'), true);`,
  'lipilekhika/effect/wasm': `
    check('transliterate_wasm', await E.Effect.runPromise(m.transliterate_wasm(TEXT, 'Normal', 'Devanagari')));
    check('Transliterator (WasmLayer)', await E.Effect.runPromise(useService((await import('lipilekhika/effect')).Transliterator).pipe(E.Effect.provide(m.WasmLayer))));`,
  'lipilekhika/effect/wasm/slim': `
    const wasm = readFileSync(requireFromHere.resolve('lipilekhika/lipilekhika.wasm'));
    check('Transliterator (WasmSlimLayer)', await E.Effect.runPromise(useService((await import('lipilekhika/effect')).Transliterator).pipe(E.Effect.provide(m.WasmSlimLayer(wasm)))));
    check('transliterate_wasm', await E.Effect.runPromise(m.transliterate_wasm(TEXT, 'Normal', 'Devanagari')));`,
  'lipilekhika/effect/node': `
    check('transliterate_node', await E.Effect.runPromise(m.transliterate_node(TEXT, 'Normal', 'Devanagari')));
    check('Transliterator (NodeLayer)', await E.Effect.runPromise(useService((await import('lipilekhika/effect')).Transliterator).pipe(E.Effect.provide(m.NodeLayer))));`
};

/** The `lipilekhika/effect*` types, as a user writes them (`effect` installed) */
const TYPES_EFFECT_CONSUMER = `import { Effect, Layer } from 'effect';
import {
  transliterate,
  Transliterator,
  PureJsLayer,
  type InvalidScriptError,
  type TransliterateError
} from 'lipilekhika/effect';
import { getScriptInputTexts } from 'lipilekhika/effect/typing';
import { WasmLayer, transliterate_wasm } from 'lipilekhika/effect/wasm';
import { WasmSlimLayer } from 'lipilekhika/effect/wasm/slim';
import { NodeLayer, transliterate_node } from 'lipilekhika/effect/node';

export const many: Effect.Effect<string[], TransliterateError> = transliterate(['ka'], 'Normal', 'Devanagari');
export const one = transliterate_wasm('ka', 'Normal', 'Devanagari');
export const native = transliterate_node('ka', 'Normal', 'Devanagari');
export const texts: Effect.Effect<string[], InvalidScriptError> = getScriptInputTexts('ITRANS');
const program: Effect.Effect<string, TransliterateError, Transliterator> = Effect.gen(function* () {
  const transliterator = yield* Transliterator;
  return yield* transliterator.transliterate('ka', 'Normal', 'Devanagari');
});
const layers: Layer.Layer<Transliterator, unknown>[] = [PureJsLayer, WasmLayer, NodeLayer, WasmSlimLayer(new Uint8Array())];
export const runs = layers.map((layer) => Effect.runPromise(program.pipe(Effect.provide(layer), Effect.orDie)));
// @ts-expect-error not a script
transliterate('ka', 'Normal', 'Klingon');
`;

/**
 * What loads `effect` without `lipilekhika/effect*`: every file (code and types) of every other
 * export of the package (all its conditions), and every file those import in the package, must
 * not import `effect` or a `lipilekhika/effect*` entry
 */
function effectImports(packageDir) {
  const IMPORTS_EFFECT =
    /(?:from\s*|\bimport\s*\(?\s*|require\(\s*)["'](?:effect|lipilekhika\/effect)(?:\/[^"']*)?["']/;
  const RELATIVE = /(?:from\s*|\bimport\s*\(?\s*|require\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
  const { exports } = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  const targets = (value) =>
    typeof value === 'string' ? [value] : Object.values(value ?? {}).flatMap(targets);
  const queue = Object.entries(exports)
    .filter(([subpath]) => !subpath.startsWith('./effect'))
    .flatMap(([, value]) => targets(value))
    .filter((file) => /\.(m|c)?js$|\.d\.(m|c)?ts$/.test(file))
    .map((file) => path.join(packageDir, file));
  const seen = new Set();
  const problems = [];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const code = readFileSync(file, 'utf8');
    const name = path.relative(packageDir, file);
    if (IMPORTS_EFFECT.test(code)) problems.push(`${name} imports effect (or lipilekhika/effect*)`);
    for (const [, relative] of code.matchAll(RELATIVE)) {
      queue.push(path.resolve(path.dirname(file), relative));
    }
  }
  if (seen.size < 10) problems.push(`only ${seen.size} files checked`);
  return problems;
}

const consumerScript = (entry, kind) => `${
  kind === 'esm'
    ? `import * as m from '${entry}';${
        entry in EFFECT_ENTRIES
          ? `
import * as E from 'effect';
const useService = (Transliterator) => E.Effect.gen(function* () {
  const transliterator = yield* Transliterator;
  return yield* transliterator.transliterate(TEXT, 'Normal', 'Devanagari');
});`
          : ''
      }
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const requireFromHere = createRequire(import.meta.url);`
    : `const m = require('${entry}');
const { readFileSync } = require('node:fs');
const requireFromHere = require;`
}
// the exit code is only cleared when every check passed, so a runtime exiting early while a
// load is pending fails too
process.exitCode = 1;
const TEXT = ${JSON.stringify(TEXT)};
const EXPECTED = ${JSON.stringify(EXPECTED)};
const checkEq = (label, actual, expected) => {
  if (actual !== expected) {
    throw new Error(label + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
};
const check = (label, actual) => checkEq(label, actual, EXPECTED);
const typeSync = (ctx) => {
  let text = '';
  for (const key of TEXT) {
    const diff = ctx.takeKeyInput(key);
    text = text.slice(0, text.length - diff.to_delete_chars_count) + diff.diff_add_text;
  }
  return text;
};
const type = async (createTypingContext) => {
  const ctx = createTypingContext('Devanagari');
  await ctx.ready;
  return typeSync(ctx);
};
async function main() {${ENTRIES[entry] ?? EFFECT_ENTRIES[entry]}
}
main().then(
  () => {
    process.exitCode = 0;
  },
  (error) => {
    console.error(error);
    process.exitCode = 1;
  }
);
`;

/** Every entry's types, as a user writes them */
const TYPES_CONSUMER = `import { transliterate, transliterate_wasm, getAllOptions, type ScriptListType } from 'lipilekhika';
import {
  transliterate_node,
  createTypingContext as createNodeTypingContext,
  isNativeAvailable,
  setNativeFallback,
  preloadNode,
  type NativeFallback
} from 'lipilekhika/node';
import {
  createTypingContext,
  getScriptKramaData,
  getScriptTypingDataMap,
  type TypingDiff
} from 'lipilekhika/typing';
import { transliterate_wasm as transliterate_wasm_entry } from 'lipilekhika/wasm';
import { initWasm, type WasmSource } from 'lipilekhika/wasm/slim';

export async function use(source: WasmSource) {
  const script: ScriptListType = 'Devanagari';
  // the pure JS API is synchronous
  const a: string = transliterate('ka', 'Normal', script);
  const many: string[] = transliterate(['ka'], 'Normal', script);
  const b: string[] = await transliterate_wasm(['ka'], 'Normal', script);
  const c: string = await transliterate_node('ka', 'Normal', script);
  const d: string = await transliterate_wasm_entry('ka', 'Normal', script);
  const options: string[] = getAllOptions('Normal', script);
  const krama: [string, string][] = getScriptKramaData(script);
  const typingMap = getScriptTypingDataMap(script).common_krama_map;
  const fallback: NativeFallback = 'js';
  setNativeFallback(fallback);
  await preloadNode();
  const native: boolean = await isNativeAvailable();
  await initWasm(source);
  const diff: TypingDiff = createTypingContext(script).takeKeyInput('k');
  const nativeDiff: TypingDiff = createNodeTypingContext(script).takeKeyInput('k');
  return [a, many, b, c, d, options, krama, typingMap, native, diff, nativeDiff];
}
`;
/** Consumers of `lipilekhika/node` traced with `@vercel/nft`, as a server bundle has them */
const TRACE_ENTRIES = {
  'import (static)': [
    'trace_static.mjs',
    `import { transliterate_node } from 'lipilekhika/node';\nexport const t = transliterate_node;\n`
  ],
  'import()': ['trace_dynamic.mjs', `export const load = () => import('lipilekhika/node');\n`],
  require: [
    'trace_require.cjs',
    `module.exports = require('lipilekhika/node').transliterate_node;\n`
  ]
};

/** The binary that `lipilekhika/node` loads on this platform (see `src/native_binding.ts`) */
function hostBinaryName() {
  const { platform, arch } = process;
  if (platform === 'linux') {
    const musl = !process.report?.getReport?.()?.header?.glibcVersionRuntime;
    return `index.linux-${arch}-${musl ? 'musl' : 'gnu'}.node`;
  }
  if (platform === 'win32') return `index.win32-${arch}-msvc.node`;
  return `index.${platform}-${arch}.node`;
}

/** @returns the number of failed checks */
async function traceNativeBinaries(app) {
  const nativeDir = path.join(app, 'node_modules', 'lipilekhika', 'dist', 'native');
  const shipped = existsSync(nativeDir)
    ? readdirSync(nativeDir).filter((file) => file.endsWith('.node'))
    : [];
  const host = hostBinaryName();
  if (!shipped.includes(host)) {
    console.log(`  FAIL nft: the package has no ${host} (has ${shipped.join(', ') || 'none'})`);
    return 1;
  }
  const nftPath = createRequire(path.join(app, 'package.json')).resolve('@vercel/nft');
  const { nodeFileTrace } = await import(pathToFileURL(nftPath).href);
  let failures = 0;
  for (const [label, [file, code]] of Object.entries(TRACE_ENTRIES)) {
    writeFileSync(path.join(app, file), code);
    const { fileList } = await nodeFileTrace([path.join(app, file)], { base: app });
    const traced = new Set(
      [...fileList]
        .filter((f) => f.endsWith('.node'))
        .map((f) => path.relative(nativeDir, path.join(app, f)))
    );
    const missing = shipped.filter((binary) => !traced.has(binary));
    const summary = `${traced.size} of ${shipped.length} binaries, ${host} ${traced.has(host) ? 'traced' : 'NOT traced'}`;
    if (missing.length === 0) {
      console.log(`  ok  nft ${label} lipilekhika/node: ${summary}`);
    } else {
      failures++;
      console.log(
        `  FAIL nft ${label} lipilekhika/node: ${summary}, not traced: ${missing.join(', ')}`
      );
    }
  }
  return failures;
}

const WASM_MODULE_CONSUMER = `import wasmModule from 'lipilekhika/lipilekhika.wasm';
import wasmModuleQuery from 'lipilekhika/lipilekhika.wasm?module';
import { initWasm } from 'lipilekhika/wasm/slim';

const module: WebAssembly.Module = wasmModule;
const moduleQuery: WebAssembly.Module = wasmModuleQuery;
export const ready = Promise.all([initWasm(module), initWasm(moduleQuery)]);
`;

/**
 * `lipilekhika/wasm/slim` given the `.wasm` file by its path, as a Node.js server does: file
 * tracers (`@vercel/nft`) must copy the file into the deployment. `[file, code, required]`: nft
 * (1.11) traces `import.meta.resolve` and a `require.resolve` whose result is kept in a variable,
 * but not `createRequire(import.meta.url).resolve` (ES modules) nor `require.resolve` written
 * inside the `readFile` call (known, reported but not failed)
 */
const TRACE_WASM_ENTRIES = {
  'import.meta.resolve': [
    'trace_wasm_meta.mjs',
    `import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { initWasm } from 'lipilekhika/wasm/slim';
export const ready = initWasm(
  await readFile(fileURLToPath(import.meta.resolve('lipilekhika/lipilekhika.wasm')))
);
`,
    true
  ],
  'require.resolve (in a variable)': [
    'trace_wasm_var.cjs',
    `const { readFileSync } = require('node:fs');
const { initWasm } = require('lipilekhika/wasm/slim');
const wasmPath = require.resolve('lipilekhika/lipilekhika.wasm');
exports.ready = initWasm(readFileSync(wasmPath));
`,
    true
  ],
  'createRequire().resolve': [
    'trace_wasm_create_require.mjs',
    `import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { initWasm } from 'lipilekhika/wasm/slim';
const require = createRequire(import.meta.url);
export const ready = initWasm(await readFile(require.resolve('lipilekhika/lipilekhika.wasm')));
`,
    false
  ],
  'readFileSync(require.resolve())': [
    'trace_wasm_inline.cjs',
    `const { readFileSync } = require('node:fs');
const { initWasm } = require('lipilekhika/wasm/slim');
exports.ready = initWasm(readFileSync(require.resolve('lipilekhika/lipilekhika.wasm')));
`,
    false
  ]
};

/** @returns the number of failed checks */
async function traceWasmFile(app) {
  const nftPath = createRequire(path.join(app, 'package.json')).resolve('@vercel/nft');
  const { nodeFileTrace } = await import(pathToFileURL(nftPath).href);
  const wasm = path.join('node_modules', 'lipilekhika', 'dist', 'lipilekhika.wasm');
  let failures = 0;
  for (const [label, [file, code, required]] of Object.entries(TRACE_WASM_ENTRIES)) {
    writeFileSync(path.join(app, file), code);
    const { fileList } = await nodeFileTrace([path.join(app, file)], { base: app });
    const name = `nft ${label} lipilekhika/lipilekhika.wasm`;
    if (fileList.has(wasm)) {
      console.log(`  ok  ${name}: traced${required ? '' : ' (not traced by nft before)'}`);
    } else if (!required) {
      console.log(`  ok  ${name}: not traced (known nft limitation)`);
    } else {
      failures++;
      console.log(`  FAIL ${name}: NOT traced`);
    }
  }
  return failures;
}

function run(command, args, cwd, options = {}) {
  const res = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: IS_WINDOWS && options.shell !== false,
    ...options
  });
  return { ok: res.status === 0, output: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() };
}

function runOrThrow(command, args, cwd) {
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', shell: IS_WINDOWS });
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${res.status})`);
}

const hasRuntime = (runtime) => run(runtime, ['--version'], process.cwd()).ok;

/**
 * The command that runs a file with a runtime. Deno: every permission (`-A`) and the
 * `node_modules` that npm installed (`--node-modules-dir=manual`, as in a project with a
 * `package.json`)
 */
const runtimeArgs = (runtime, file) =>
  runtime === 'deno' ? ['run', '-A', '--node-modules-dir=manual', file] : [file];

/**
 * `lipilekhika/node` under Deno with no permissions (no `--allow-read`, `--allow-env`,
 * `--allow-sys`, `--allow-ffi`): importing it must not throw, `isNativeAvailable` is `false`, the
 * calls reject (Deno's `NotCapable`, not an uncaught error that ends the process) and the JS
 * fallback gives the JS output
 */
const DENO_RESTRICTED = `import * as m from 'lipilekhika/node';
process.exitCode = 1;
const TEXT = ${JSON.stringify(TEXT)};
const EXPECTED = ${JSON.stringify(EXPECTED)};
const checkEq = (label, actual, expected) => {
  if (actual !== expected) {
    throw new Error(label + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
};
async function main() {
  checkEq('isNativeAvailable', await m.isNativeAvailable(), false);
  const error = await m.transliterate_node(TEXT, 'Normal', 'Devanagari').then(
    (out) => 'no error: ' + out,
    (e) => (e instanceof Error ? 'rejected' : 'rejected with a non-Error: ' + e)
  );
  checkEq('transliterate_node without permissions', error, 'rejected');
  const ctx = m.createTypingContext('Devanagari');
  checkEq('typing without permissions', await ctx.ready.then(() => 'ready', () => 'rejected'), 'rejected');
  const warn = console.warn;
  let warnings = 0;
  console.warn = () => warnings++;
  m.setNativeFallback('js');
  await m.preloadNode();
  checkEq('transliterate_node (JS fallback)', await m.transliterate_node(TEXT, 'Normal', 'Devanagari'), EXPECTED);
  console.warn = warn;
  checkEq('JS fallback warnings', warnings, 1);
}
main().then(
  () => {
    process.exitCode = 0;
  },
  (error) => {
    console.error(error);
    process.exitCode = 1;
  }
);
`;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lipilekhika-package-'));
let failed = 0;
try {
  let tarball = arg('--tarball');
  if (tarball) {
    tarball = path.resolve(tarball);
  } else {
    runOrThrow('npm', ['pack', '--pack-destination', tmp], PACKAGE_ROOT);
    tarball = path.join(
      tmp,
      readdirSync(tmp).find((f) => f.endsWith('.tgz'))
    );
  }
  const app = path.join(tmp, 'app');
  mkdirSync(app);
  // a CommonJS package (no `"type": "module"`): `.mjs` / `.mts` are ES modules, `.cjs` / `.cts`
  // CommonJS
  writeFileSync(path.join(app, 'package.json'), '{ "private": true }\n');
  runOrThrow(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      tarball,
      `typescript@${TYPESCRIPT_VERSION}`,
      `@vercel/nft@${NFT_VERSION}`
    ],
    app
  );

  // `effect` is an optional peer dependency: not installed with the package, and imported by no
  // file of the other entries
  const packageDir = path.join(app, 'node_modules', 'lipilekhika');
  const effectProblems = [
    ...(existsSync(path.join(app, 'node_modules', 'effect'))
      ? ['`effect` was installed with the package']
      : []),
    ...effectImports(packageDir)
  ];
  if (effectProblems.length === 0) {
    console.log('  ok  effect: not installed, imported only by lipilekhika/effect*');
  } else {
    failed++;
    console.log(`  FAIL effect stays out\n${effectProblems.join('\n').replace(/^/gm, '        ')}`);
  }

  // the default runtimes are skipped when not installed, the ones given must all be there
  const explicit = arg('--runtimes');
  const runtimes = (explicit ?? 'node,bun,deno').split(',').filter((runtime) => {
    if (hasRuntime(runtime)) return true;
    if (explicit) throw new Error(`${runtime} (from --runtimes) not found`);
    console.log(`  --  ${runtime} not found, skipped`);
    return false;
  });
  if (runtimes.length === 0) throw new Error('no runtime to run the checks with');

  let i = 0;
  for (const [entry] of Object.entries(ENTRIES)) {
    for (const kind of ['esm', 'cjs']) {
      const file = `check_${i++}.${kind === 'esm' ? 'mjs' : 'cjs'}`;
      writeFileSync(path.join(app, file), consumerScript(entry, kind));
      for (const runtime of runtimes) {
        const label = `${runtime.padEnd(4)} ${kind === 'esm' ? 'import ' : 'require'} ${entry}`;
        const res = run(runtime, runtimeArgs(runtime, file), app);
        if (res.ok) {
          console.log(`  ok  ${label}`);
        } else {
          failed++;
          console.log(`  FAIL ${label}\n${res.output.replace(/^/gm, '        ')}`);
        }
      }
    }
  }
  if (runtimes.includes('deno')) {
    writeFileSync(path.join(app, 'check_deno_restricted.mjs'), DENO_RESTRICTED);
    const label = 'deno import  lipilekhika/node (no permissions)';
    const res = run(
      'deno',
      ['run', '--no-prompt', '--node-modules-dir=manual', 'check_deno_restricted.mjs'],
      app
    );
    if (res.ok) {
      console.log(`  ok  ${label}`);
    } else {
      failed++;
      console.log(`  FAIL ${label}\n${res.output.replace(/^/gm, '        ')}`);
    }
  }

  // types: ESM and CommonJS (`nodenext`; `node16`, where a CommonJS file can not `require` an ES
  // module, so it needs the CommonJS types of the `require` condition), and a bundler
  writeFileSync(path.join(app, 'types_esm.mts'), TYPES_CONSUMER);
  writeFileSync(path.join(app, 'types_cjs.cts'), TYPES_CONSUMER);
  writeFileSync(path.join(app, 'types_wasm_module.mts'), WASM_MODULE_CONSUMER);
  writeFileSync(path.join(app, 'types_bundler.ts'), TYPES_CONSUMER);
  writeFileSync(path.join(app, 'types_wasm_module_bundler.ts'), WASM_MODULE_CONSUMER);
  const tsc = path.join(app, 'node_modules', 'typescript', 'bin', 'tsc');
  const TSC_COMMON = ['--noEmit', '--strict', '--lib', 'es2022,dom'];
  for (const [label, args] of [
    [
      'nodenext (ESM + CommonJS)',
      ['--module', 'nodenext', 'types_esm.mts', 'types_cjs.cts', 'types_wasm_module.mts']
    ],
    ['node16 (ESM + CommonJS)', ['--module', 'node16', 'types_esm.mts', 'types_cjs.cts']],
    [
      'bundler',
      [
        '--module',
        'esnext',
        '--moduleResolution',
        'bundler',
        'types_bundler.ts',
        'types_wasm_module_bundler.ts'
      ]
    ]
  ]) {
    const res = run(process.execPath, [tsc, ...TSC_COMMON, ...args], app, { shell: false });
    if (res.ok) {
      console.log(`  ok  types ${label}`);
    } else {
      failed++;
      console.log(`  FAIL types ${label}\n${res.output.replace(/^/gm, '        ')}`);
    }
  }

  // without `effect`, `lipilekhika/effect` fails to load on its missing import (the other entries
  // ran above without it)
  writeFileSync(
    path.join(app, 'check_effect_missing.mjs'),
    "await import('lipilekhika/effect');\n"
  );
  const expectLoadError = (label, pattern) => {
    const res = run(process.execPath, ['check_effect_missing.mjs'], app, { shell: false });
    if (!res.ok && pattern.test(res.output)) {
      console.log(`  ok  ${label}`);
    } else {
      failed++;
      console.log(`  FAIL ${label}\n${res.output.replace(/^/gm, '        ')}`);
    }
  };
  expectLoadError(
    "node import  lipilekhika/effect without effect: fails on the import of 'effect'",
    /Cannot find (package|module) 'effect'/
  );

  // a project with `effect` 3: npm installs it next to the package (an `effect` peer range of 4
  // made npm refuse, ERESOLVE), the other entries are unaffected, `lipilekhika/effect` says it
  // needs 4
  const install3 = run('npm', ['install', '--no-audit', '--no-fund', 'effect@3'], app);
  if (install3.ok) {
    console.log('  ok  npm install effect@3 next to the package');
    expectLoadError(
      'node import  lipilekhika/effect with effect 3: needs effect 4',
      /lipilekhika\/effect needs effect 4/
    );
  } else {
    failed++;
    console.log(`  FAIL npm install effect@3\n${install3.output.replace(/^/gm, '        ')}`);
  }

  // `effect` installed: the lowest version the entries support
  const effectVersion = '4.0.0';
  runOrThrow('npm', ['install', '--no-audit', '--no-fund', `effect@${effectVersion}`], app);
  for (const entry of Object.keys(EFFECT_ENTRIES)) {
    const file = `check_${i++}.mjs`;
    writeFileSync(path.join(app, file), consumerScript(entry, 'esm'));
    for (const runtime of runtimes) {
      const label = `${runtime.padEnd(4)} import  ${entry} (effect@${effectVersion})`;
      const res = run(runtime, runtimeArgs(runtime, file), app);
      if (res.ok) {
        console.log(`  ok  ${label}`);
      } else {
        failed++;
        console.log(`  FAIL ${label}\n${res.output.replace(/^/gm, '        ')}`);
      }
    }
  }
  writeFileSync(path.join(app, 'types_effect.mts'), TYPES_EFFECT_CONSUMER);
  writeFileSync(path.join(app, 'types_effect_bundler.ts'), TYPES_EFFECT_CONSUMER);
  for (const [label, args] of [
    ['nodenext', ['--module', 'nodenext', 'types_effect.mts']],
    ['bundler', ['--module', 'esnext', '--moduleResolution', 'bundler', 'types_effect_bundler.ts']]
  ]) {
    // what `effect` needs: ES2015+ (generators) and the `Disposable` types
    const EFFECT_TSC = ['--noEmit', '--strict', '--target', 'es2022'];
    const lib = ['--lib', 'es2022,dom,esnext.disposable'];
    const res = run(process.execPath, [tsc, ...EFFECT_TSC, ...lib, ...args], app, { shell: false });
    if (res.ok) {
      console.log(`  ok  types lipilekhika/effect* ${label} (effect@${effectVersion})`);
    } else {
      failed++;
      console.log(
        `  FAIL types lipilekhika/effect* ${label}\n${res.output.replace(/^/gm, '        ')}`
      );
    }
  }

  // file tracing (Vercel, Next.js, SvelteKit's adapter-vercel): the native binaries are deployed
  failed += await traceNativeBinaries(app);
  failed += await traceWasmFile(app);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`package check failed (${failed})`);
  process.exit(1);
}
console.log('package check passed');
