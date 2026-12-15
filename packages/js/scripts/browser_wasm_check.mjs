// Checks the WASM entries the way a browser app gets them: packs the package (or takes a packed
// tarball), installs it with the bundlers in one temp project, builds a page per bundler and entry
// and runs it in a headless Chrome / Chromium (the one installed on the machine, through
// `playwright-core`; no browser is downloaded), served from a local server with no other network.
//
// - Vite 8 (build, and the dev server): `lipilekhika/wasm` (its `browser` build: the `.wasm` file is
//   emitted as an asset and fetched, the base64 module is not in the entry's chunks, no warning),
//   `lipilekhika/wasm/slim` with `lipilekhika/lipilekhika.wasm?url` (no base64 anywhere) and
//   `transliterate_wasm` of `lipilekhika` (the embedded base64 module, loaded on first use)
// - webpack 5 (`target: 'web'`): `lipilekhika/wasm` (the `.wasm` asset, no warning) and `lipilekhika`
// - esbuild, Rollup (`@rollup/plugin-node-resolve` with `browser: true`), Rolldown
//   (`--platform browser`): they leave `new URL('../lipilekhika.wasm', import.meta.url)` as it is, so
//   `lipilekhika/wasm` falls back to the embedded module (one warning) unless the `.wasm` file is
//   copied above the bundle (as the docs say: then no warning); `lipilekhika` works as is
// - the UMD build (`dist/lipilekhika.umd.js`): `window.lipilekhika.transliterate` and a typing
//   session of `lipilekhika.typing`, its script data (fetched from the CDN URL of the same version)
//   served from the package; in a Node.js VM too
// - Browser ESM with no bundler (the CDN usage of the docs): the package's `dist/` served as it is
//   and imported by `<script type="module">` pages: `dist/esm/index.mjs` (`transliterate` loads no
//   WASM, `transliterate_wasm` the embedded module), `dist/esm/wasm.browser.mjs` (fetches the `.wasm`
//   file next to it, no warning), `dist/esm/wasm_slim.mjs` (`initWasm(fetch(...))`) and
//   `dist/esm/typing.mjs` (a typing session). Without a browser their static and dynamic imports are
//   checked to be there
//
// Without a browser, the builds and their outputs (assets, chunks) and the UMD in a VM are still
// checked and the runs in the browser are skipped (`--require-browser` fails instead). The browser
// is `CHROME_PATH`, or found where Chrome / Chromium is usually installed.
//
//   bun run build && bun run test:browser
//   node scripts/browser_wasm_check.mjs --tarball lipilekhika-1.1.0.tgz   (a tarball packed before)
//   node scripts/browser_wasm_check.mjs --only vite,umd,cdn                (some of the checks)
//   node scripts/browser_wasm_check.mjs --require-browser                  (fail without a browser)
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const IS_WINDOWS = process.platform === 'win32';
/** pinned: a new release of a tool must not change the result of an unchanged commit (the same
 * versions as `bundler_check.mjs`) */
const TOOLS = {
  esbuild: '0.28.2',
  rollup: '4.69.3',
  '@rollup/plugin-node-resolve': '16.0.3',
  rolldown: '1.4.0',
  webpack: '5.113.0',
  'webpack-cli': '7.3.1',
  vite: '8.4.1',
  'playwright-core': '1.65.1'
};

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const only = arg('--only')?.split(',');
const REQUIRE_BROWSER = process.argv.includes('--require-browser');
const CONCURRENCY = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));
const selected = (label) => !only || only.some((name) => label.startsWith(name));
/** the Browser ESM checks (`cdn esm ...`): `--only cdn` or `--only esm` */
const selectedCdn = (label) => selected(label) || selected(label.replace(/^cdn /, ''));

const TEXT = 'namaskAra';
const EXPECTED = 'नमस्कार';
/** the start of the base64 of a `.wasm` file (`\0asm`): the embedded module */
const WASM_BASE64_MAGIC = 'AGFzbQ';

// --- the pages ---

/** What every page runs: `window.__report` is a promise of `{ result }` or `{ error }` */
const report = (setup, call) => `
window.__report = (async () => {
  try {${setup}
    return { result: await ${call} };
  } catch (error) {
    return { error: String((error && error.message) || error) };
  }
})();
`;
const CALL = `transliterate_wasm(${JSON.stringify(TEXT)}, 'Normal', 'Devanagari')`;
const ENTRIES = {
  wasm: `import { transliterate_wasm } from 'lipilekhika/wasm';\n${report('', CALL)}`,
  root: `import { transliterate_wasm } from 'lipilekhika';\n${report('', CALL)}`,
  // Vite only (`?url`)
  'slim-url': `import { initWasm, transliterate_wasm } from 'lipilekhika/wasm/slim';
import wasmUrl from 'lipilekhika/lipilekhika.wasm?url';
${report('\n    await initWasm(wasmUrl);', CALL)}`
};
const HTML = (script) =>
  `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body>${script}</body></html>\n`;
/**
 * A typing session (`TEXT` typed key by key into a Devanagari context, the diffs applied), as the
 * source of an async function of `createTypingContext`: it resolves with the typed text. In the
 * pages and in the Node.js VM
 */
const TYPE_TEXT = `async (createTypingContext) => {
  const ctx = createTypingContext('Devanagari');
  await ctx.ready;
  let typed = '';
  for (const key of ${JSON.stringify(TEXT)}) {
    const diff = ctx.takeKeyInput(key);
    if (diff.to_delete_chars_count > 0) typed = typed.slice(0, -diff.to_delete_chars_count);
    typed += diff.diff_add_text;
  }
  return typed;
}`;
const UMD_HTML = HTML(`<script src="./lipilekhika.umd.js"></script>
<script>
${report(
  `
    await lipilekhika.preloadAllScriptData();
    const typed = await (${TYPE_TEXT})(lipilekhika.typing.createTypingContext);
    if (typed !== ${JSON.stringify(EXPECTED)}) throw new Error('typing: ' + JSON.stringify(typed));`,
  `lipilekhika.transliterate(${JSON.stringify(TEXT)}, 'Normal', 'Devanagari')`
)}</script>`);

/**
 * The pages of the Browser ESM checks (no bundler): `out/cdn/<page>.html` next to the package's
 * `dist/` (`out/cdn/dist`), importing its files by relative URL as a page does from a CDN
 */
const CDN_PAGE = (imports, setup, call) =>
  HTML(`<script type="module">
${imports}
${report(setup, call)}</script>`);
const CDN_CASES = [
  {
    id: 'cdn esm index.mjs (transliterate)',
    page: 'index-js',
    imports: ['esm/index.mjs'],
    html: CDN_PAGE(
      `import { transliterate } from './dist/esm/index.mjs';`,
      '',
      `transliterate(${JSON.stringify(TEXT)}, 'Normal', 'Devanagari')`
    ),
    // no WASM at all: neither the `.wasm` file nor the chunk of the embedded module (`bind-*.js`)
    expect: { warnings: 0, wasmFetched: false, base64Loaded: false, bindFetched: false }
  },
  {
    id: 'cdn esm index.mjs (transliterate_wasm)',
    page: 'index-wasm',
    imports: ['esm/index.mjs'],
    html: CDN_PAGE(`import { transliterate_wasm } from './dist/esm/index.mjs';`, '', CALL),
    expect: { warnings: 0, wasmFetched: false, base64Loaded: true, bindFetched: true }
  },
  {
    id: 'cdn esm wasm.browser.mjs',
    page: 'wasm-browser',
    imports: ['esm/wasm.browser.mjs', 'lipilekhika.wasm'],
    html: CDN_PAGE(`import { transliterate_wasm } from './dist/esm/wasm.browser.mjs';`, '', CALL),
    // `new URL('../lipilekhika.wasm', import.meta.url)` is there: no fallback
    expect: { warnings: 0, wasmFetched: true, base64Loaded: false, bindFetched: false }
  },
  {
    id: 'cdn esm wasm_slim.mjs (fetch)',
    page: 'wasm-slim',
    imports: ['esm/wasm_slim.mjs', 'lipilekhika.wasm'],
    html: CDN_PAGE(
      `import { initWasm, transliterate_wasm } from './dist/esm/wasm_slim.mjs';`,
      `\n    await initWasm(fetch('./dist/lipilekhika.wasm'));`,
      CALL
    ),
    expect: { warnings: 0, wasmFetched: true, base64Loaded: false, bindFetched: false }
  },
  {
    id: 'cdn esm typing.mjs',
    page: 'typing',
    imports: ['esm/typing.mjs'],
    html: CDN_PAGE(
      `import { createTypingContext } from './dist/esm/typing.mjs';`,
      '',
      `(${TYPE_TEXT})(createTypingContext)`
    ),
    expect: { warnings: 0, wasmFetched: false, base64Loaded: false, bindFetched: false }
  }
];

const VITE_CONFIG = (outDir) => `export default {
  base: './',
  logLevel: 'warn',
  cacheDir: '.vite-cache',
  build: { outDir: ${JSON.stringify(outDir)}, emptyOutDir: true }
};
`;
const WEBPACK_CONFIG = `module.exports = (env) => ({
  mode: 'production',
  target: 'web',
  entry: env.entry,
  output: { path: env.out, filename: 'main.js', publicPath: 'auto', clean: true }
});
`;
const ROLLUP_CONFIG = `import { nodeResolve } from '@rollup/plugin-node-resolve';
const { INPUT, OUT } = process.env;
export default {
  input: INPUT,
  plugins: [nodeResolve({ browser: true })],
  output: { dir: OUT, format: 'esm', entryFileNames: 'main.js' }
};
`;

/**
 * The checks. `expect`:
 * - `wasmAsset`: a `.wasm` file is in the build output
 * - `base64`: where the base64 module is in the output: `'none'`, `'lazy'` (only in chunks loaded on
 *   demand, not in the entry's static imports) or `'eager'`
 * - `warnings`: `console.warn` calls in the browser (1: fell back to the embedded module)
 * - `wasmFetched`: the browser fetched a `.wasm` file (HTTP 200: without the copied file it tries,
 *   gets a 404 and falls back)
 * - `base64Loaded`: the browser loaded the base64 module
 */
const CASES = [
  {
    id: 'vite wasm',
    tool: 'vite',
    entry: 'wasm',
    expect: { wasmAsset: true, base64: 'lazy', warnings: 0, wasmFetched: true, base64Loaded: false }
  },
  {
    id: 'vite slim + ?url',
    tool: 'vite',
    entry: 'slim-url',
    expect: { wasmAsset: true, base64: 'none', warnings: 0, wasmFetched: true, base64Loaded: false }
  },
  {
    id: 'vite root (embedded)',
    tool: 'vite',
    entry: 'root',
    expect: {
      wasmAsset: false,
      base64: 'lazy',
      warnings: 0,
      wasmFetched: false,
      base64Loaded: true
    }
  },
  {
    id: 'webpack wasm',
    tool: 'webpack',
    entry: 'wasm',
    expect: { wasmAsset: true, base64: 'lazy', warnings: 0, wasmFetched: true, base64Loaded: false }
  },
  {
    id: 'webpack root (embedded)',
    tool: 'webpack',
    entry: 'root',
    expect: {
      wasmAsset: false,
      base64: 'lazy',
      warnings: 0,
      wasmFetched: false,
      base64Loaded: true
    }
  },
  ...['esbuild', 'rollup', 'rolldown'].flatMap((tool) => [
    {
      id: `${tool} wasm`,
      tool,
      entry: 'wasm',
      // the URL is left as is: the `.wasm` file is not there, the embedded module is used
      expect: {
        wasmAsset: false,
        base64: 'lazy',
        warnings: 1,
        wasmFetched: false,
        base64Loaded: true
      }
    },
    {
      id: `${tool} wasm + .wasm copied`,
      tool,
      entry: 'wasm',
      copyWasm: true,
      expect: {
        wasmAsset: false,
        base64: 'lazy',
        warnings: 0,
        wasmFetched: true,
        base64Loaded: false
      }
    },
    {
      id: `${tool} root (embedded)`,
      tool,
      entry: 'root',
      expect: {
        wasmAsset: false,
        base64: 'lazy',
        warnings: 0,
        wasmFetched: false,
        base64Loaded: true
      }
    }
  ])
];

// --- processes ---

/** Runs a command without blocking (the builds run in parallel), resolves with its output */
function exec(command, args, cwd, env = {}, timeoutMs = 5 * 60_000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      shell: IS_WINDOWS,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => {
      output += `\n(timed out after ${timeoutMs / 1000} s)`;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (error) => (output += `\n${error.message}`));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: output.trim() });
    });
  });
}

function runOrThrow(command, args, cwd, env = {}) {
  const res = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    shell: IS_WINDOWS,
    env: { ...process.env, ...env }
  });
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${res.status})`);
}

const has = (command) => spawnSync(command, ['--version'], { shell: IS_WINDOWS }).status === 0;
const bin = (app, name) =>
  path.join(app, 'node_modules', '.bin', IS_WINDOWS ? `${name}.cmd` : name);
const indent = (text) => text.replace(/^/gm, '        ');
const tail = (text, lines = 25) => text.split('\n').slice(-lines).join('\n');
const idOf = (label) => label.replace(/\W+/g, '-');

async function pool(tasks, limit) {
  const results = Array.from({ length: tasks.length });
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

const usedPorts = new Set();
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => {
        if (usedPorts.has(port)) return freePort().then(resolve, reject);
        usedPorts.add(port);
        resolve(port);
      });
    });
  });

/** The installed Chrome / Chromium, or `null`. `CHROME_PATH`, when set, is the only one tried */
function findBrowser() {
  if (process.env.CHROME_PATH) {
    return existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : null;
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean)
      .map((dir) => path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  ];
  return candidates.find((file) => file && existsSync(file)) ?? null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  // `WebAssembly.instantiateStreaming` needs it (else wasm-bindgen warns and compiles the bytes)
  '.wasm': 'application/wasm',
  '.css': 'text/css'
};

/** A static file server of `root` on 127.0.0.1 */
function serve(root) {
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const file = path.join(root, pathname);
    if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r))
      })
    );
  });
}

// --- the outputs ---

let failed = 0;
const pass = (label, note) => ({ label, ok: true, note });
const failure = (label, detail) => ({ label, ok: false, detail });
const skipped = (label, note) => ({ label, ok: true, skipped: true, note });
function print(results) {
  for (const r of results.flat().filter(Boolean)) {
    if (r.skipped) console.log(`  --  ${r.label} (${r.note})`);
    else if (r.ok) console.log(`  ok  ${r.label}${r.note ? ` (${r.note})` : ''}`);
    else {
      failed++;
      console.log(`  FAIL ${r.label}\n${indent(r.detail)}`);
    }
  }
}

const filesIn = (dir) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => statSync(path.join(dir, f)).isFile());
const hasBase64 = (file) => readFileSync(file, 'utf8').includes(WASM_BASE64_MAGIC);

/** The JS files a page loads before running: its scripts, modulepreloads and static imports */
function eagerFiles(dir, html) {
  const page = readFileSync(path.join(dir, html), 'utf8');
  const queue = [
    ...page.matchAll(/<(?:script[^>]*\ssrc|link[^>]*\shref)="([^"]+\.(?:m|c)?js)"/g)
  ].map((m) => path.join(dir, m[1]));
  const seen = new Set();
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const code = readFileSync(file, 'utf8');
    // static `import ... from '...'`, `import '...'`, `export ... from '...'` (not `import(...)`)
    for (const m of code.matchAll(
      /(?:\bimport|\bexport)\s*(?:[\w$*{},\s]+?\s*from\s*)?["'`](\.{1,2}\/[^"'`]+)["'`]/g
    )) {
      queue.push(path.resolve(path.dirname(file), m[1]));
    }
  }
  return [...seen];
}

/**
 * The files a Browser ESM page of `dist/` can load from `entries` (relative to `dist`): their static
 * and dynamic relative imports, followed. `missing`: imports that are not there; `bare`: static
 * imports of a package name (a browser cannot resolve them without an import map)
 */
function importGraph(dist, entries) {
  const queue = entries.map((f) => path.join(dist, f));
  const seen = new Set();
  const missing = [];
  const bare = [];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!existsSync(file)) {
      missing.push(path.relative(dist, file));
      continue;
    }
    if (!/\.(m|c)?js$/.test(file)) continue;
    const code = readFileSync(file, 'utf8');
    for (const m of code.matchAll(
      /(?:\bimport|\bexport)\s*(?:[\w$*{},\s]+?\s*from\s*)?["'](\.{1,2}\/[^"']+)["']|\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g
    )) {
      queue.push(path.resolve(path.dirname(file), m[1] ?? m[2]));
    }
    for (const m of code.matchAll(
      /(?:^|;)\s*(?:import|export)\s*(?:[\w$*{},\s]+?\s*from\s*)?["']([^./"'][^"']*)["']/gm
    )) {
      bare.push(`${path.relative(dist, file)}: ${m[1]}`);
    }
  }
  return { files: seen.size - missing.length, missing, bare };
}

/** Where the base64 module is in a build: `none`, `lazy` or `eager` (see `CASES`) */
function base64Placement(dir, html) {
  const js = filesIn(dir)
    .filter((f) => /\.(m|c)?js$/.test(f))
    .map((f) => path.join(dir, f));
  const withBase64 = js.filter(hasBase64);
  if (withBase64.length === 0) return 'none';
  return eagerFiles(dir, html).some(hasBase64) ? 'eager' : 'lazy';
}

/** The build's output checks (no browser needed) */
function checkOutput(c, dir) {
  const problems = [];
  const files = filesIn(dir);
  const wasmAssets = files.filter((f) => f.endsWith('.wasm'));
  if (c.expect.wasmAsset !== wasmAssets.length > 0) {
    problems.push(
      `.wasm asset: expected ${c.expect.wasmAsset ? 'one' : 'none'}, got ${wasmAssets.join(', ') || 'none'}`
    );
  }
  if (c.tool === 'vite' && c.expect.wasmAsset && !wasmAssets.some((f) => f.startsWith('assets'))) {
    problems.push(`.wasm asset not in assets/: ${wasmAssets.join(', ')}`);
  }
  const placement = base64Placement(dir, 'index.html');
  if (placement !== c.expect.base64) {
    problems.push(`base64 module: expected ${c.expect.base64}, got ${placement}`);
  }
  const kib = (f) => (statSync(path.join(dir, f)).size / 1024).toFixed(0);
  const note = `${wasmAssets.length ? `.wasm ${kib(wasmAssets[0])} KiB, ` : ''}base64 ${placement}`;
  return { problems, note };
}

// --- the browser ---

/**
 * Opens a page in a new browser context (no cache shared with another check), waits for its
 * report. Only 127.0.0.1 is reachable; `routes` answers other URLs (the UMD's CDN)
 */
async function runPage(browser, url, routes) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const warnings = [];
  const errors = [];
  const requests = [];
  const scripts = [];
  page.on('console', (msg) => {
    if (msg.type() === 'warning') warnings.push(msg.text());
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('response', async (res) => {
    const u = res.url();
    requests.push(`${u} ${res.status()}`);
    if (/\.(m|c)?js(\?|$)/.test(u) || res.headers()['content-type']?.includes('javascript')) {
      scripts.push(
        res.body().then(
          (b) => ({ url: u, body: b.toString('utf8') }),
          () => null
        )
      );
    }
  });
  await context.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    const answer = routes?.(u);
    if (answer) return route.fulfill(answer);
    if (u.hostname === '127.0.0.1' || u.protocol === 'data:') return route.continue();
    return route.abort('blockedbyclient');
  });
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
    await page.waitForFunction(() => window.__report !== undefined, null, { timeout: 30_000 });
    const out = await page.evaluate(() => window.__report);
    // the fallback warns after a failed fetch: let late messages arrive
    await page.waitForTimeout(100);
    const loaded = (await Promise.all(scripts)).filter(Boolean);
    return {
      ...out,
      warnings,
      errors,
      wasmFetched: requests.some((r) => /\.wasm(\?\S*)? 200$/.test(r)),
      base64Loaded: loaded.some((s) => s.body.includes(WASM_BASE64_MAGIC)),
      // the package's chunk of the embedded module (Browser ESM, not bundled)
      bindFetched: requests.some((r) => /\/bind-[\w-]+\.js \d+$/.test(r)),
      requests
    };
  } finally {
    await context.close();
  }
}

/** The browser run of a check against `expect` */
function browserProblems(c, out) {
  const problems = [];
  if (out.result !== EXPECTED) problems.push(`result: ${JSON.stringify(out.result ?? out.error)}`);
  if (out.errors.length > 0) problems.push(`page errors: ${out.errors.join(' | ')}`);
  if (out.warnings.length !== c.expect.warnings) {
    problems.push(
      `console.warn: expected ${c.expect.warnings}, got ${out.warnings.length}: ${out.warnings.join(' | ')}`
    );
  }
  if (out.wasmFetched !== c.expect.wasmFetched) {
    problems.push(`.wasm fetched: expected ${c.expect.wasmFetched}, got ${out.wasmFetched}`);
  }
  if (out.base64Loaded !== c.expect.base64Loaded) {
    problems.push(
      `base64 module loaded: expected ${c.expect.base64Loaded}, got ${out.base64Loaded}`
    );
  }
  if (c.expect.bindFetched !== undefined && out.bindFetched !== c.expect.bindFetched) {
    problems.push(`bind-*.js fetched: expected ${c.expect.bindFetched}, got ${out.bindFetched}`);
  }
  if (problems.length > 0) problems.push(`requests: ${out.requests.join(', ')}`);
  return problems;
}

/** Starts the Vite dev server of a check's project, resolves with its URL and a `stop` */
async function viteDev(app, projectDir) {
  const port = await freePort();
  const child = spawn(
    bin(app, 'vite'),
    ['--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'], shell: IS_WINDOWS, detached: !IS_WINDOWS }
  );
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const stop = () => {
    try {
      if (IS_WINDOWS) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
      else process.kill(-child.pid);
    } catch {}
  };
  const url = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 120 && child.exitCode === null; i++) {
    if (
      await fetch(url).then(
        (r) => r.ok,
        () => false
      )
    )
      return { url, stop };
    await new Promise((r) => setTimeout(r, 250));
  }
  stop();
  throw new Error(`vite dev did not start:\n${tail(output)}`);
}

// --- builds ---

/**
 * Builds a check's page (not Vite: `copyViteBuild`) into `out/<id>/bundle`, with the `.wasm` file
 * copied to `out/<id>` (above the bundle) for `copyWasm`
 */
async function build(app, c) {
  const id = idOf(c.id);
  const site = path.join(app, 'out', id);
  const out = path.join(site, 'bundle');
  mkdirSync(site, { recursive: true });
  const source = path.join(app, 'src', `${c.entry}.mjs`);
  let res;
  if (c.tool === 'webpack') {
    res = await exec(
      bin(app, 'webpack'),
      ['--config', 'webpack.config.cjs', '--env', `entry=${source}`, '--env', `out=${out}`],
      app
    );
    if (res.ok)
      writeFileSync(path.join(out, 'index.html'), HTML('<script src="./main.js"></script>'));
  } else if (c.tool === 'esbuild') {
    res = await exec(
      bin(app, 'esbuild'),
      [
        source,
        '--bundle',
        '--platform=browser',
        '--format=esm',
        // the fallback's base64 module is a chunk loaded on demand
        '--splitting',
        `--outdir=${out}`,
        '--entry-names=main'
      ],
      app
    );
  } else if (c.tool === 'rollup') {
    res = await exec(
      bin(app, 'rollup'),
      ['-c', 'rollup.config.mjs', '--environment', `INPUT:${source},OUT:${out}`],
      app
    );
  } else if (c.tool === 'rolldown') {
    res = await exec(
      bin(app, 'rolldown'),
      [
        source,
        '--platform',
        'browser',
        '--format',
        'esm',
        '--dir',
        out,
        '--entry-file-names',
        'main.js'
      ],
      app
    );
  }
  if (!res.ok) return { error: tail(res.output) };
  if (c.tool !== 'webpack') {
    writeFileSync(
      path.join(out, 'index.html'),
      HTML('<script type="module" src="./main.js"></script>')
    );
  }
  if (c.copyWasm) {
    copyFileSync(
      path.join(app, 'node_modules', 'lipilekhika', 'dist', 'lipilekhika.wasm'),
      path.join(site, 'lipilekhika.wasm')
    );
  }
  return { dir: out, url: `/${id}/bundle/index.html` };
}

/** The UMD build in a Node.js VM: its script data fetched from the CDN URL of its version */
async function umdInVm(app, version) {
  const dist = path.join(app, 'node_modules', 'lipilekhika', 'dist');
  const fetched = [];
  const context = vm.createContext({
    console,
    setTimeout,
    URL,
    TextEncoder,
    TextDecoder,
    fetch: async (url) => {
      fetched.push(String(url));
      const m =
        /^https:\/\/cdn\.jsdelivr\.net\/npm\/lipilekhika@([^/]+)\/dist\/(umd_json\/.+)$/.exec(
          String(url)
        );
      const file = m && path.join(dist, m[2]);
      if (!m || m[1] !== version || !existsSync(file))
        return new Response('not found', { status: 404 });
      return new Response(readFileSync(file), { headers: { 'content-type': 'application/json' } });
    }
  });
  vm.runInContext(readFileSync(path.join(dist, 'lipilekhika.umd.js'), 'utf8'), context);
  const lib = context.lipilekhika;
  if (typeof lib?.transliterate !== 'function')
    throw new Error('no globalThis.lipilekhika.transliterate');
  if (typeof lib.typing?.createTypingContext !== 'function')
    throw new Error('no lipilekhika.typing');
  const result = await lib.transliterate(TEXT, 'Normal', 'Devanagari');
  if (result !== EXPECTED) {
    throw new Error(`transliterate: ${JSON.stringify(result)} (fetched ${fetched.join(', ')})`);
  }
  // the same typing session as the pages (the function made in the VM, as a page would)
  const typed = await vm.runInContext(`(${TYPE_TEXT})`, context)(lib.typing.createTypingContext);
  if (typed !== EXPECTED) {
    throw new Error(`typing: ${JSON.stringify(typed)} (fetched ${fetched.join(', ')})`);
  }
  await lib.preloadAllScriptData();
  return `transliterate, typing and preloadAllScriptData, script data from lipilekhika@${version} on the CDN (${fetched.length} files)`;
}

/** Answers the UMD's CDN requests from the installed package (offline) */
const umdRoutes = (app, version) => (url) => {
  if (url.hostname !== 'cdn.jsdelivr.net') return null;
  const m = /^\/npm\/lipilekhika@([^/]+)\/dist\/(umd_json\/.+)$/.exec(url.pathname);
  const file = m && path.join(app, 'node_modules', 'lipilekhika', 'dist', m[2]);
  if (!m || m[1] !== version || !existsSync(file)) return { status: 404, body: 'not found' };
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*' },
    body: readFileSync(file)
  };
};

// --- main ---

const hasBun = has('bun');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'lipilekhika-browser-'));
let browser = null;
let server = null;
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
  mkdirSync(path.join(app, 'src'), { recursive: true });
  writeFileSync(path.join(app, 'package.json'), '{ "private": true, "type": "module" }\n');
  const specs = Object.entries(TOOLS).map(([name, version]) => `${name}@${version}`);
  const started = Date.now();
  // playwright-core does not download browsers, the variable makes sure of it
  const installEnv = { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' };
  if (hasBun) runOrThrow('bun', ['add', '--no-summary', tarball, ...specs], app, installEnv);
  else {
    runOrThrow(
      'npm',
      ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball, ...specs],
      app,
      installEnv
    );
  }
  console.log(
    `Installed with ${hasBun ? 'bun' : 'npm'} in ${((Date.now() - started) / 1000).toFixed(1)} s`
  );
  const version = JSON.parse(
    readFileSync(path.join(app, 'node_modules', 'lipilekhika', 'package.json'), 'utf8')
  ).version;

  for (const [name, code] of Object.entries(ENTRIES)) {
    writeFileSync(path.join(app, 'src', `${name}.mjs`), code);
  }
  writeFileSync(path.join(app, 'webpack.config.cjs'), WEBPACK_CONFIG);
  writeFileSync(path.join(app, 'rollup.config.mjs'), ROLLUP_CONFIG);
  const cases = CASES.filter((c) => selected(c.id));
  // a Vite project per entry: `index.html` + `main.js`, built once (`out/vite-build-<entry>`)
  const viteEntries = [...new Set(cases.filter((c) => c.tool === 'vite').map((c) => c.entry))];
  for (const entry of viteEntries) {
    const project = path.join(app, `vite-${entry}`);
    mkdirSync(project);
    writeFileSync(path.join(project, 'main.js'), ENTRIES[entry]);
    writeFileSync(
      path.join(project, 'index.html'),
      HTML('<script type="module" src="./main.js"></script>')
    );
    writeFileSync(
      path.join(project, 'vite.config.mjs'),
      VITE_CONFIG(path.join(app, 'out', `vite-build-${entry}`))
    );
  }

  const executablePath = findBrowser();
  if (executablePath) {
    // a CommonJS package: `require`, its named exports are not all seen by `import`
    const { chromium } = createRequire(path.join(app, 'package.json'))('playwright-core');
    browser = await chromium.launch({ executablePath, headless: true });
    console.log(`Browser: ${executablePath} (${browser.version()})`);
  } else if (REQUIRE_BROWSER) {
    throw new Error(
      'no Chrome / Chromium found (set CHROME_PATH), and --require-browser was given'
    );
  } else {
    console.log(
      'Browser: no Chrome / Chromium found (set CHROME_PATH): the runs in a browser are skipped'
    );
  }
  server = await serve(path.join(app, 'out'));

  console.log(`Builds (${CONCURRENCY} at a time) and runs in the browser`);
  // the Vite builds first (shared by the checks of an entry)
  const viteBuilds = Object.fromEntries(
    await Promise.all(
      viteEntries.map(async (entry) => [
        entry,
        await exec(bin(app, 'vite'), ['build'], path.join(app, `vite-${entry}`))
      ])
    )
  );
  print(
    await pool(
      cases.map((c) => async () => {
        const label = `${c.id}`;
        if (c.tool === 'vite' && !viteBuilds[c.entry].ok) {
          return failure(label, `build failed:\n${tail(viteBuilds[c.entry].output)}`);
        }
        const built = c.tool === 'vite' ? await copyViteBuild(app, c) : await build(app, c);
        if (built.error) return failure(label, `build failed:\n${built.error}`);
        const { problems, note } = checkOutput(c, built.dir);
        if (problems.length > 0) return failure(label, `build output:\n${problems.join('\n')}`);
        if (!browser) return skipped(label, `${note}; output checked, not run: no browser`);
        const out = await runPage(browser, server.url + built.url);
        const runProblems = browserProblems(c, out);
        if (runProblems.length > 0)
          return failure(label, `in the browser:\n${runProblems.join('\n')}`);
        return pass(
          label,
          `${note}; ${EXPECTED}, ${out.warnings.length} warnings, ${out.wasmFetched ? '.wasm fetched' : 'embedded module'}`
        );
      }),
      CONCURRENCY
    )
  );

  console.log('Vite dev server');
  print(
    await pool(
      cases
        .filter((c) => c.tool === 'vite')
        .map((c) => async () => {
          const label = `${c.id} (dev)`;
          if (!browser) return skipped(label, 'not run: no browser');
          let dev;
          try {
            dev = await viteDev(app, path.join(app, `vite-${c.entry}`));
            const out = await runPage(browser, dev.url);
            // in dev the dependencies are pre-bundled, the embedded module is a chunk loaded on
            // demand as in the build
            const runProblems = browserProblems(c, out);
            if (runProblems.length > 0) return failure(label, runProblems.join('\n'));
            return pass(
              label,
              `${EXPECTED}, ${out.warnings.length} warnings, ${out.wasmFetched ? '.wasm fetched' : 'embedded module'}`
            );
          } catch (error) {
            return failure(label, String(error.stack ?? error));
          } finally {
            dev?.stop();
          }
        }),
      // one Vite dev server per project, they can run at once
      CONCURRENCY
    )
  );

  console.log('UMD (dist/lipilekhika.umd.js)');
  if (selected('umd')) {
    const results = [];
    try {
      results.push(pass('umd in a Node.js VM', await umdInVm(app, version)));
    } catch (error) {
      results.push(failure('umd in a Node.js VM', String(error.stack ?? error)));
    }
    const site = path.join(app, 'out', 'umd');
    mkdirSync(site, { recursive: true });
    copyFileSync(
      path.join(app, 'node_modules', 'lipilekhika', 'dist', 'lipilekhika.umd.js'),
      path.join(site, 'lipilekhika.umd.js')
    );
    writeFileSync(path.join(site, 'index.html'), UMD_HTML);
    if (!browser) results.push(skipped('umd in the browser', 'not run: no browser'));
    else {
      const out = await runPage(browser, `${server.url}/umd/index.html`, umdRoutes(app, version));
      const cdn = out.requests.filter((r) => r.startsWith('https://cdn.jsdelivr.net/'));
      if (out.result !== EXPECTED || out.errors.length > 0 || out.warnings.length > 0) {
        results.push(
          failure(
            'umd in the browser',
            `${JSON.stringify({ result: out.result, error: out.error, errors: out.errors, warnings: out.warnings })}\nrequests: ${out.requests.join(', ')}`
          )
        );
      } else {
        results.push(
          pass(
            'umd in the browser',
            `window.lipilekhika.transliterate and typing, ${cdn.length} CDN files served locally`
          )
        );
      }
    }
    print(results);
  }

  console.log('Browser ESM, no bundler (dist/ as a CDN serves it)');
  const cdnCases = CDN_CASES.filter((c) => selectedCdn(c.id));
  if (cdnCases.length > 0) {
    const site = path.join(app, 'out', 'cdn');
    const dist = path.join(site, 'dist');
    // the files a CDN serves of the package (not the native binaries, not needed in a browser)
    cpSync(path.join(app, 'node_modules', 'lipilekhika', 'dist'), dist, {
      recursive: true,
      filter: (src) => path.basename(src) !== 'native'
    });
    print(
      await pool(
        cdnCases.map((c) => async () => {
          writeFileSync(path.join(site, `${c.page}.html`), c.html);
          const graph = importGraph(dist, c.imports);
          if (graph.missing.length > 0 || graph.bare.length > 0) {
            return failure(
              c.id,
              [
                graph.missing.length > 0 && `not in dist/: ${graph.missing.join(', ')}`,
                graph.bare.length > 0 && `bare imports: ${graph.bare.join(', ')}`
              ]
                .filter(Boolean)
                .join('\n')
            );
          }
          const note = `${graph.files} files`;
          if (!browser) return skipped(c.id, `${note} there; not run: no browser`);
          const out = await runPage(browser, `${server.url}/cdn/${c.page}.html`);
          const runProblems = browserProblems(c, out);
          if (runProblems.length > 0) return failure(c.id, runProblems.join('\n'));
          return pass(
            c.id,
            `${note}; ${EXPECTED}, ${out.warnings.length} warnings, ${out.wasmFetched ? '.wasm fetched' : out.base64Loaded ? 'embedded module' : 'no WASM'}`
          );
        }),
        CONCURRENCY
      )
    );
  }
} finally {
  await browser?.close().catch(() => {});
  await server?.close();
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`browser check failed (${failed})`);
  process.exit(1);
}
console.log('browser check passed');

/** A Vite check's page: the Vite build of its entry, copied to `out/<id>/bundle` */
async function copyViteBuild(app, c) {
  const id = idOf(c.id);
  const out = path.join(app, 'out', id, 'bundle');
  cpSync(path.join(app, 'out', `vite-build-${c.entry}`), out, { recursive: true });
  return { dir: out, url: `/${id}/bundle/index.html` };
}
