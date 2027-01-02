// Runtime check: loads the JS, WASM and N-API variants and verifies that they work and agree.
//
// Run against the source (needs the built `wasm/pkg` and `binding/pkg`):
//   bunx vite-node scripts/runtime_check.mjs
//   bun scripts/runtime_check.mjs
// Run against the built package (`bun run build` first):
//   node scripts/runtime_check.mjs --dist
//   bun scripts/runtime_check.mjs --dist
//
// The work deliberately runs in a function that is NOT top-level awaited. Top-level await keeps
// the module evaluation pending, which hides runtimes exiting early while a load is pending
// (Bun did not keep the event loop alive during `WebAssembly.instantiateStreaming`, so it exited
// silently with code 0 before the WASM module was ready). The exit code starts as a failure and
// is only cleared after every check passed, so such a silent early exit fails this script.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.exitCode = 1;

const USE_DIST = process.argv.includes('--dist');
/** dist: file URL (node, bun); source: absolute path (vite-node does not resolve computed relative imports) */
const target = (dist_path, source_path) =>
  USE_DIST
    ? new URL(dist_path, import.meta.url).href
    : fileURLToPath(new URL(source_path, import.meta.url));
const RUNTIME = typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`;

const CASES = [
  ['namaskAra', 'Normal', 'Devanagari'],
  ['rAmaH', 'Normal', 'Telugu'],
  ['कृष्णः', 'Devanagari', 'Normal'],
  ['ಶಙ್ಖ', 'Kannada', 'Brahmi'],
  ['𑀕𑀗𑁆𑀕𑀸', 'Brahmi', 'Tamil']
];
const TYPING_INPUT = 'namaskAra';

/** For the N-API context, which loads its native binding asynchronously (`ready`) */
async function emulateTyping(createTypingContext, text, script) {
  const ctx = createTypingContext(script);
  await ctx.ready;
  return typeKeys(ctx, text);
}

/** Types `text` into a context which is ready (the pure JS one is, as soon as it is created) */
function typeKeys(ctx, text) {
  let result = '';
  for (const key of text) {
    const { diff_add_text, to_delete_chars_count } = ctx.takeKeyInput(key);
    // to_delete_chars_count is in UTF-16 code units (JS and N-API alike)
    if (to_delete_chars_count > 0) result = result.slice(0, -to_delete_chars_count);
    result += diff_add_text;
  }
  return result;
}

/**
 * The pure JS API is synchronous (the script data is embedded): `transliterate` returns the
 * text, not a promise, and a new typing context types its first key without awaiting `ready`
 */
function checkSync(label, transliterate, createTypingContext) {
  const [text, from, to] = CASES[0];
  const out = transliterate(text, from, to);
  check(`js   ${label} transliterate is synchronous`, typeof out, 'string');
  const many = transliterate([text], from, to);
  check(`js   ${label} transliterate (array) is synchronous`, Array.isArray(many), true);
  check(
    `js   ${label} typing without awaiting ready`,
    typeKeys(createTypingContext('Devanagari'), TYPING_INPUT),
    out
  );
}

function check(label, actual, expected) {
  if (actual !== expected) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
    );
  }
  console.log(`  ok  ${label} -> ${JSON.stringify(actual)}`);
}

async function main() {
  const main_mod = await import(target('../dist/esm/index.mjs', '../src/index.ts'));
  const node_mod = await import(target('../dist/esm/node.mjs', '../src/node.ts'));
  console.log(`Runtime check (${RUNTIME}, ${USE_DIST ? 'dist' : 'source'})`);

  const typing_mod = await import(target('../dist/esm/typing.mjs', '../src/typing.ts'));
  checkSync('esm', main_mod.transliterate, typing_mod.createTypingContext);

  await main_mod.preloadWasm();
  await node_mod.preloadNode();

  for (const [text, from, to] of CASES) {
    const expected = main_mod.transliterate(text, from, to);
    check(`wasm   ${from} -> ${to}`, await main_mod.transliterate_wasm(text, from, to), expected);
    check(`napi   ${from} -> ${to}`, await node_mod.transliterate_node(text, from, to), expected);
  }

  // array input (single WASM / N-API call for many texts)
  const texts = CASES.filter((c) => c[1] === 'Normal').map((c) => c[0]);
  const expected_many = main_mod.transliterate(texts, 'Normal', 'Devanagari');
  check(
    'wasm   many',
    (await main_mod.transliterate_wasm(texts, 'Normal', 'Devanagari')).join('|'),
    expected_many.join('|')
  );
  check(
    'napi   many',
    (await node_mod.transliterate_node(texts, 'Normal', 'Devanagari')).join('|'),
    expected_many.join('|')
  );

  // `lipilekhika/wasm` (dist: through the package's own `exports`, as a consumer resolves it)
  const wasm_mod = await import(USE_DIST ? 'lipilekhika/wasm' : target('', '../src/wasm.ts'));
  const [text, from, to] = CASES[0];
  check(
    `wasm (lipilekhika/wasm)`,
    await wasm_mod.transliterate_wasm(text, from, to),
    await main_mod.transliterate(text, from, to)
  );

  // CommonJS (`require`, through the package's own `exports`): its own module graph, so it loads
  // every module again
  if (USE_DIST) {
    const require = createRequire(import.meta.url);
    const cjs_root = require('lipilekhika');
    const cjs_wasm = require('lipilekhika/wasm');
    const cjs_node = require('lipilekhika/node');
    const cjs_typing = require('lipilekhika/typing');
    checkSync('cjs', cjs_root.transliterate, cjs_typing.createTypingContext);
    const expected = main_mod.transliterate(text, from, to);
    check('js   cjs (lipilekhika)', cjs_root.transliterate(text, from, to), expected);
    check('wasm cjs (lipilekhika)', await cjs_root.transliterate_wasm(text, from, to), expected);
    check(
      'wasm cjs (lipilekhika/wasm)',
      await cjs_wasm.transliterate_wasm(text, from, to),
      expected
    );
    check(
      'napi cjs (lipilekhika/node)',
      await cjs_node.transliterate_node(text, from, to),
      expected
    );
    const typed = typeKeys(cjs_typing.createTypingContext('Devanagari'), TYPING_INPUT);
    check(
      'napi cjs typing',
      await emulateTyping(cjs_node.createTypingContext, TYPING_INPUT, 'Devanagari'),
      typed
    );
  }

  // Every WASM entry shares one wasm-bindgen instance: once one has loaded it, the others reuse
  // it and load nothing. So each other way of loading is checked in a fresh process.
  if (USE_DIST) {
    for (const mode of Object.keys(ISOLATED_CHECKS)) {
      const res = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), '--dist', `--isolated=${mode}`],
        { encoding: 'utf8' }
      );
      process.stdout.write(res.stdout);
      if (res.status !== 0) {
        throw new Error(`isolated check ${mode} failed:\n${res.stderr}`);
      }
    }
  }

  // typing: JS context vs N-API context
  const typed_js = typeKeys(typing_mod.createTypingContext('Devanagari'), TYPING_INPUT);
  check(
    'napi   typing',
    await emulateTyping(node_mod.createTypingContext, TYPING_INPUT, 'Devanagari'),
    typed_js
  );

  process.exitCode = 0;
  console.log('Runtime check passed');
}

const WASM_BYTES = () => readFileSync(new URL('../dist/lipilekhika.wasm', import.meta.url));
/** run alone in a process each (dist), see `main` */
const ISOLATED_CHECKS = {
  'slim (WebAssembly.Module)': async (slim) => {
    await slim.initWasm(new WebAssembly.Module(WASM_BYTES()));
  },
  'slim (bytes)': async (slim) => {
    await slim.initWasm(WASM_BYTES());
  },
  'slim (DataView)': async (slim) => {
    const bytes = WASM_BYTES();
    await slim.initWasm(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  },
  'slim (Promise<bytes>)': async (slim) => {
    await slim.initWasm(Promise.resolve(WASM_BYTES()));
  },
  // the default embedded module (`dist/esm/wasm.mjs`, base64 decoded to bytes)
  'embedded (no undici)': null,
  // a native binary that can not be found (eg. an unsupported platform): the errors are reported
  // on the calls, the process is not ended by an unhandled rejection
  'napi missing binary': null,
  // the same with the opt-in JS fallback: `setNativeFallback('js')` (ESM) and
  // `LIPILEKHIKA_NATIVE_FALLBACK=js` (CommonJS), one warning in all
  'napi js fallback': null,
  // the `browser` build fetches `../lipilekhika.wasm`: Bun can fetch a file URL (loaded from the
  // file), Node can not and falls back to the embedded module (asserted, not only logged)
  browser: null,
  // `lipilekhika` and `slim` called at the same time: the module is instantiated once (the second
  // entry waits for the first one's load)
  'shared load': null,
  // `lipilekhika/node` in a `node:worker_threads` Worker (its own module graph and N-API
  // environment): transliteration and typing work there too
  'napi worker_threads': null
};

/**
 * Loading from a `WebAssembly.Module` or bytes must not touch the `Response` / `Request` globals:
 * in Node.js their first access loads `undici` (~20 ms of cold start). Not `browser`: its `fetch`
 * of a file URL loads `undici` on purpose.
 */
const NO_UNDICI_CHECKS = new Set([
  'embedded (no undici)',
  'slim (WebAssembly.Module)',
  'slim (bytes)',
  'slim (DataView)',
  'slim (Promise<bytes>)'
]);

/** What the Worker of `napi worker_threads` runs (an ES module, given as a `data:` URL) */
const WORKER_SOURCE = (nodeUrl) => `
import { parentPort } from 'node:worker_threads';
const node = await import(${JSON.stringify(nodeUrl)});
const ctx = node.createTypingContext('Devanagari');
await ctx.ready;
let typed = '';
for (const key of ${JSON.stringify(TYPING_INPUT)}) {
  const { diff_add_text, to_delete_chars_count } = ctx.takeKeyInput(key);
  if (to_delete_chars_count > 0) typed = typed.slice(0, -to_delete_chars_count);
  typed += diff_add_text;
}
parentPort.postMessage({
  native: await node.isNativeAvailable(),
  result: await node.transliterate_node(...${JSON.stringify(CASES[0])}),
  typed
});
`;

async function isolated(mode) {
  const [text, from, to] = CASES[0];
  const { transliterate } = await import(target('../dist/esm/index.mjs', ''));
  const expected = transliterate(text, from, to);
  let actual;
  let loaded = 'file';
  if (mode === 'shared load') {
    let instantiated = 0;
    const instantiate = WebAssembly.instantiate;
    WebAssembly.instantiate = (...args) => {
      // only lipilekhika's module (its wasm-bindgen imports): Node 22's own `fetch` (undici)
      // instantiates its HTTP parser module when the global `Response` is first used
      if (args[1]?.['./lipilekhika_wasm_bg.js']) instantiated++;
      return instantiate.apply(WebAssembly, args);
    };
    const root = await import(target('../dist/esm/index.mjs', ''));
    const slim = await import(target('../dist/esm/wasm_slim.mjs', ''));
    const [a, b] = await Promise.all([
      root.transliterate_wasm(text, from, to),
      slim.initWasm(WASM_BYTES()).then(() => slim.transliterate_wasm(text, from, to))
    ]);
    check('wasm shared load (lipilekhika + slim)', a, expected);
    check('wasm shared load (slim)', b, expected);
    check('wasm shared load: instantiated', instantiated, 1);
    process.exitCode = 0;
    return;
  }
  if (mode === 'napi missing binary') {
    process.env.LIPILEKHIKA_NATIVE_LIBRARY_PATH = '/nonexistent/lipilekhika.node';
    const node = await import(target('../dist/esm/node.mjs', ''));
    const ctx = node.createTypingContext('Devanagari');
    // let a rejection that nothing handles end the process (as Node does) before checking
    await new Promise((resolve) => setTimeout(resolve, 50));
    const errors = [];
    await ctx.ready.catch((e) => errors.push(e.message));
    try {
      ctx.takeKeyInput('k');
    } catch (e) {
      errors.push(e.message);
    }
    await node.transliterate_node(text, from, to).catch((e) => errors.push(e.message));
    check('napi missing binary: errors', errors.length, 3);
    for (const message of errors) {
      if (!message.includes('Missing native Lipilekhika binary')) {
        throw new Error(`napi missing binary: unexpected error ${JSON.stringify(message)}`);
      }
    }
    process.exitCode = 0;
    return;
  }
  if (mode === 'napi js fallback') {
    process.env.LIPILEKHIKA_NATIVE_LIBRARY_PATH = '/nonexistent/lipilekhika.node';
    const warnings = [];
    console.warn = (message) => warnings.push(String(message));
    const node = await import(target('../dist/esm/node.mjs', ''));
    check('napi js fallback: isNativeAvailable', await node.isNativeAvailable(), false);
    node.setNativeFallback('js');
    check('napi js fallback (esm)', await node.transliterate_node(text, from, to), expected);
    process.env.LIPILEKHIKA_NATIVE_FALLBACK = 'js';
    const cjs_node = createRequire(import.meta.url)('lipilekhika/node');
    check('napi js fallback (cjs)', await cjs_node.transliterate_node(text, from, to), expected);
    // once per process, though the ESM and the CommonJS build each fell back
    check('napi js fallback: warnings', warnings.length, 1);
    if (!warnings[0].includes('native binary not found: LIPILEKHIKA_NATIVE_LIBRARY_PATH=')) {
      throw new Error(`napi js fallback: unexpected warning ${JSON.stringify(warnings[0])}`);
    }
    process.exitCode = 0;
    return;
  }
  if (mode === 'napi worker_threads') {
    const { Worker } = await import('node:worker_threads');
    const nodeUrl = target('../dist/esm/node.mjs', '');
    const worker = new Worker(
      new URL(`data:text/javascript,${encodeURIComponent(WORKER_SOURCE(nodeUrl))}`)
    );
    const out = await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`worker exited (${code}) without a result`)));
    });
    await worker.terminate();
    const { createTypingContext } = await import(target('../dist/esm/typing.mjs', ''));
    check('napi worker_threads: isNativeAvailable', out.native, true);
    check('napi worker_threads: transliterate_node', out.result, expected);
    check(
      'napi worker_threads: typing',
      out.typed,
      await emulateTyping(createTypingContext, TYPING_INPUT, 'Devanagari')
    );
    process.exitCode = 0;
    return;
  }
  if (mode === 'browser') {
    const warn = console.warn;
    console.warn = () => (loaded = 'embedded fallback');
    const mod = await import(target('../dist/esm/wasm.browser.mjs', ''));
    actual = await mod.transliterate_wasm(text, from, to);
    console.warn = warn;
    // Bun's `fetch` reads the file URL, Node's can not (so it must fall back, with one warning)
    check(
      'wasm browser: loaded from',
      loaded,
      typeof Bun !== 'undefined' ? 'file' : 'embedded fallback'
    );
  } else if (mode === 'embedded (no undici)') {
    const mod = await import(target('../dist/esm/wasm.mjs', ''));
    await mod.preloadWasm();
    actual = await mod.transliterate_wasm(text, from, to);
  } else {
    const slim = await import(target('../dist/esm/wasm_slim.mjs', ''));
    await ISOLATED_CHECKS[mode](slim);
    actual = await slim.transliterate_wasm(text, from, to);
  }
  check(`wasm ${mode}${mode === 'browser' ? ` (${loaded})` : ''}`, actual, expected);
  if (
    NO_UNDICI_CHECKS.has(mode) &&
    typeof Bun === 'undefined' &&
    Array.isArray(process.moduleLoadList)
  ) {
    check(
      `wasm ${mode}: undici not loaded`,
      process.moduleLoadList.some((m) => m.includes('undici')),
      false
    );
  }
  process.exitCode = 0;
}

const ISOLATED_MODE = process.argv.find((a) => a.startsWith('--isolated='))?.split('=')[1];

// not awaited on purpose (see the note at the top)
(ISOLATED_MODE ? isolated(ISOLATED_MODE) : main()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
