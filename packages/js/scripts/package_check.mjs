// Checks the package the way a user gets it: packs it (or takes a packed tarball), installs the
// tarball in a temp project and
// - loads every entry with `import` (ESM) and `require` (CommonJS) under Node and Bun, each entry
//   in its own process (the WASM entries share one wasm-bindgen instance, so a process that used
//   two of them would only ever check the first one's way of loading it): the pure JS, WASM and
//   N-API (native binary of this platform) transliteration and typing agree with the expected text
// - type-checks a consumer of every entry with TypeScript, as an ES module and as CommonJS
//   (`moduleResolution` `nodenext`) and for a bundler (`moduleResolution` `bundler`)
// - traces `lipilekhika/node` (`import` and `require`) with `@vercel/nft`, the file tracer of
//   Vercel, Next.js and SvelteKit's adapter-vercel: the native binary of this platform and every
//   other one in the package (all of them in a release build) must be in the traced files, or a
//   deployment made by those tools has no binary
//
//   bun run build && bun run test:package
//   node scripts/package_check.mjs --tarball lipilekhika-1.1.0.tgz   (a tarball packed before)
//   node scripts/package_check.mjs --runtimes node                     (only Node)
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
/** installed in the consumer (the release checks run without the repo's dependencies) */
const NFT_VERSION = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  .devDependencies['@vercel/nft'];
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
    check('transliterate', await m.transliterate(TEXT, 'Normal', 'Devanagari'));
    check('transliterate (array)', (await m.transliterate([TEXT], 'Normal', 'Devanagari'))[0]);
    check('transliterate_wasm', await m.transliterate_wasm(TEXT, 'Normal', 'Devanagari'));
    checkEq('transliterate_wasm (brahmi)', await m.transliterate_wasm('गङ्गा', 'Devanagari', 'Brahmi'), '𑀕𑀗𑁆𑀕𑀸');
    checkEq('transliterate_wasm (surrogate)', await m.transliterate_wasm('ka\\ud800kha', 'Normal', 'Devanagari'), 'क\\ufffdख');
    checkEq('transliterate_wasm (options)', await m.transliterate_wasm('गङ्गा', 'Devanagari', 'Gujarati', { 'brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra': true }), 'ગંગા');
    if (!m.SCRIPT_LIST.includes('Devanagari')) throw new Error('SCRIPT_LIST');`,
  'lipilekhika/node': `
    check('transliterate_node', await m.transliterate_node(TEXT, 'Normal', 'Devanagari'));
    checkEq('transliterate_node (ascii out)', await m.transliterate_node(EXPECTED, 'Devanagari', 'Normal'), TEXT);
    checkEq('transliterate_node (brahmi)', await m.transliterate_node('गङ्गा', 'Devanagari', 'Brahmi'), '𑀕𑀗𑁆𑀕𑀸');
    checkEq('transliterate_node (array)', (await m.transliterate_node([TEXT, 'ka\\ud800kha'], 'Normal', 'Devanagari')).join('|'), EXPECTED + '|क\\ufffdख');
    checkEq('transliterate_node (options)', await m.transliterate_node('गङ्गा', 'Devanagari', 'Gujarati', { 'brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra': true }), 'ગંગા');
    check('typing (N-API)', await type(m.createTypingContext));`,
  'lipilekhika/typing': `
    check('typing', await type(m.createTypingContext));`,
  'lipilekhika/wasm': `
    check('transliterate_wasm', await m.transliterate_wasm(TEXT, 'Normal', 'Devanagari'));
    checkEq('transliterate_wasm (array)', (await m.transliterate_wasm([TEXT, 'गङ्गा'], 'Devanagari', 'Gujarati')).join('|'), TEXT + '|ગઙ્ગા');`,
  'lipilekhika/wasm/slim': `
    await m.initWasm(readFileSync(requireFromHere.resolve('lipilekhika/lipilekhika.wasm')));
    check('transliterate_wasm', await m.transliterate_wasm(TEXT, 'Normal', 'Devanagari'));`
};

const consumerScript = (entry, kind) => `${
  kind === 'esm'
    ? `import * as m from '${entry}';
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
const type = async (createTypingContext) => {
  const ctx = createTypingContext('Devanagari');
  await ctx.ready;
  let text = '';
  for (const key of TEXT) {
    const diff = ctx.takeKeyInput(key);
    text = text.slice(0, text.length - diff.to_delete_chars_count) + diff.diff_add_text;
  }
  return text;
};
async function main() {${ENTRIES[entry]}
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
import { transliterate_node, createTypingContext as createNodeTypingContext } from 'lipilekhika/node';
import { createTypingContext, type TypingDiff } from 'lipilekhika/typing';
import { transliterate_wasm as transliterate_wasm_entry } from 'lipilekhika/wasm';
import { initWasm, type WasmSource } from 'lipilekhika/wasm/slim';

export async function use(source: WasmSource) {
  const script: ScriptListType = 'Devanagari';
  const a: string = await transliterate('ka', 'Normal', script);
  const b: string[] = await transliterate_wasm(['ka'], 'Normal', script);
  const c: string = await transliterate_node('ka', 'Normal', script);
  const d: string = await transliterate_wasm_entry('ka', 'Normal', script);
  const options: string[] = await getAllOptions('Normal', script);
  await initWasm(source);
  const diff: TypingDiff = createTypingContext(script).takeKeyInput('k');
  const native: TypingDiff = createNodeTypingContext(script).takeKeyInput('k');
  return [a, b, c, d, options, diff, native];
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
import { initWasm } from 'lipilekhika/wasm/slim';

const module: WebAssembly.Module = wasmModule;
export const ready = initWasm(module);
`;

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

  const runtimes = (arg('--runtimes') ?? 'node,bun').split(',').filter((runtime) => {
    if (hasRuntime(runtime)) return true;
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
        const res = run(runtime, [file], app);
        if (res.ok) {
          console.log(`  ok  ${label}`);
        } else {
          failed++;
          console.log(`  FAIL ${label}\n${res.output.replace(/^/gm, '        ')}`);
        }
      }
    }
  }

  // types: ESM and CommonJS (`nodenext`; `node16`, where a CommonJS file can not `require` an ES
  // module, so it needs the CommonJS types of the `require` condition), and a bundler
  writeFileSync(path.join(app, 'types_esm.mts'), TYPES_CONSUMER);
  writeFileSync(path.join(app, 'types_cjs.cts'), TYPES_CONSUMER);
  writeFileSync(path.join(app, 'types_wasm_module.mts'), WASM_MODULE_CONSUMER);
  writeFileSync(path.join(app, 'types_bundler.ts'), TYPES_CONSUMER);
  const tsc = path.join(app, 'node_modules', 'typescript', 'bin', 'tsc');
  const TSC_COMMON = ['--noEmit', '--strict', '--lib', 'es2022,dom'];
  for (const [label, args] of [
    [
      'nodenext (ESM + CommonJS)',
      ['--module', 'nodenext', 'types_esm.mts', 'types_cjs.cts', 'types_wasm_module.mts']
    ],
    ['node16 (ESM + CommonJS)', ['--module', 'node16', 'types_esm.mts', 'types_cjs.cts']],
    ['bundler', ['--module', 'esnext', '--moduleResolution', 'bundler', 'types_bundler.ts']]
  ]) {
    const res = run(process.execPath, [tsc, ...TSC_COMMON, ...args], app, { shell: false });
    if (res.ok) {
      console.log(`  ok  types ${label}`);
    } else {
      failed++;
      console.log(`  FAIL types ${label}\n${res.output.replace(/^/gm, '        ')}`);
    }
  }

  // file tracing (Vercel, Next.js, SvelteKit's adapter-vercel): the native binaries are deployed
  failed += await traceNativeBinaries(app);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`package check failed (${failed})`);
  process.exit(1);
}
console.log('package check passed');
