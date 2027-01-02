// Checks `lipilekhika/node`, `lipilekhika/wasm` and `transliterate_wasm` of `lipilekhika` the way
// they are used through bundlers and server frameworks: packs the package (or takes a packed
// tarball), installs it with every tool in one temp project, builds consumers (`import` and
// `require`) with each and runs what was built.
//
// - bundlers that put the package into the output (esbuild, Rollup, Rolldown, webpack (also
//   minified), Vite SSR, Bun; `import` and `require`, ESM (also as one file, without code
//   splitting) and CommonJS output). Every bundle runs with the installed package hidden (the whole
//   `node_modules/lipilekhika`), so a bundle that still reads the package from the build machine's
//   `node_modules` does not pass:
//   - `lipilekhika/node`: out of the box it fails with "Missing native Lipilekhika binary" (the
//     expected behaviour of each bundle is listed in `NATIVE_OUT_OF_THE_BOX`, a change either way
//     fails); with `LIPILEKHIKA_NATIVE_LIBRARY_PATH` it uses the native binary (transliteration and
//     typing), with `LIPILEKHIKA_NATIVE_FALLBACK=js` and no binary the JS engine
//   - `lipilekhika/wasm` and `lipilekhika` (`transliterate_wasm`): the embedded module, bundled
//   - `lipilekhika/effect`, `/effect/wasm` and `/effect/typing` (`import` only, with `effect`): they
//     import the package by its name (`lipilekhika/wasm`), which every bundler resolves
//   - none of the other bundles has any code of `effect` in it (it is installed in the project)
// - deployments (Vite SSR and SvelteKit adapter-node, run where `node_modules` is installed; Next.js
//   standalone, SvelteKit adapter-vercel, Netlify Functions and Nitro, copied out of the project and
//   run with the project's package hidden, as on a server that only has the deployment): the native
//   binary must work, and every binary the package ships (all platforms in a release build) must
//   be in the deployment. The known exceptions (Next.js and Netlify's esbuild bundler without the
//   config of the docs) must still build and load. Each one also has WASM routes (separate files,
//   so the `lipilekhika/node` route is traced alone): `lipilekhika/wasm` and `lipilekhika`, and for
//   Next.js the edge runtime (`lipilekhika/wasm`, which imports `lipilekhika.wasm?module`, and
//   `lipilekhika/wasm/slim` given `lipilekhika/lipilekhika.wasm?module`)
// - pnpm's default (isolated, symlinked) layout, in its own project when pnpm is installed
//   (`--pnpm-strict`: fail when it is not): `@vercel/nft` traces every binary through the
//   `.pnpm` store, and Next.js standalone works with the config for pnpm (the `.pnpm` path) and,
//   with Turbopack, the one of the docs. With webpack the config of the docs makes a
//   `node_modules/lipilekhika` directory that hides the package's link (known, checked)
//
// The tools are pinned below and installed with Bun (the fastest; `--pm npm` or `--pm pnpm` for
// another one, npm when Bun is not there; pnpm with the hoisted layout, as npm). Everything builds
// in parallel, then every bundle and deployment runs at once with the package hidden.
//
//   bun run build && bun run test:bundlers
//   node scripts/bundler_check.mjs --tarball lipilekhika-1.1.0.tgz   (a tarball packed before)
//   node scripts/bundler_check.mjs --only esbuild,next                 (some of the checks)
//   node scripts/bundler_check.mjs --pm npm                            (install with npm)
//   node scripts/bundler_check.mjs --only pnpm --pnpm-strict           (the pnpm layout, required)
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const IS_WINDOWS = process.platform === 'win32';
/** pinned: a new release of a tool must not change the result of an unchanged commit */
const TOOLS = {
  esbuild: '0.28.2',
  rollup: '4.69.3',
  '@rollup/plugin-node-resolve': '16.0.3',
  '@rollup/plugin-commonjs': '29.0.3',
  rolldown: '1.4.0',
  webpack: '5.113.0',
  'webpack-cli': '7.3.1',
  vite: '8.4.1',
  next: '16.5.0',
  react: '19.3.1',
  'react-dom': '19.3.1',
  nitropack: '2.14.0',
  '@netlify/zip-it-and-ship-it': '16.7.0',
  '@sveltejs/kit': '3.4.1',
  '@sveltejs/adapter-node': '6.0.6',
  '@sveltejs/adapter-vercel': '7.0.5',
  '@sveltejs/vite-plugin-svelte': '7.3.3',
  svelte: '5.60.2'
};
/** `effect` (an optional peer dependency), the repo's exact version */
const EFFECT_VERSION = JSON.parse(
  readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')
).devDependencies.effect.replace(/^[\^~]/, '');
/** the pnpm (isolated layout) project: Next.js and the file tracer (the repo's exact version) */
const STRICT_TOOLS = {
  next: TOOLS.next,
  react: TOOLS.react,
  'react-dom': TOOLS['react-dom'],
  '@vercel/nft': JSON.parse(
    readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')
  ).devDependencies['@vercel/nft'].replace(/^[\^~]/, '')
};

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const only = arg('--only')?.split(',');
const PNPM_STRICT_REQUIRED = process.argv.includes('--pnpm-strict');
/** builds at the same time (each one is a process, Next.js builds use several cores) */
const CONCURRENCY = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));

const TEXT = 'namaskAra';
const EXPECTED = 'नमस्कार';
const MISSING = 'Missing native Lipilekhika binary';

/**
 * The `lipilekhika/node` bundles that use the native binary out of the box, with the package
 * hidden (the others must fail with the missing binary error): none, a bundler does not copy the
 * binaries into its output
 */
const NATIVE_OUT_OF_THE_BOX = new Set([]);

/** What every `lipilekhika/node` consumer reports (the module is `m`), as JSON */
const NODE_REPORT = `
  const out = { native: await m.isNativeAvailable() };
  try {
    out.result = await m.transliterate_node(${JSON.stringify(TEXT)}, 'Normal', 'Devanagari');
  } catch (error) {
    out.error = String(error && error.message);
  }
  if (out.native === true) {
    try {
      const ctx = m.createTypingContext('Devanagari');
      await ctx.ready;
      let typed = '';
      for (const key of ${JSON.stringify(TEXT)}) {
        const diff = ctx.takeKeyInput(key);
        typed = typed.slice(0, typed.length - diff.to_delete_chars_count) + diff.diff_add_text;
      }
      out.typed = typed;
    } catch (error) {
      out.typingError = String(error && error.message);
    }
  }
  return out;`;
/** What every WASM consumer reports (the module is `w`, `setup` runs first), as JSON */
const wasmReport = (setup = '') => `
  const out = {};
  try {${setup}
    out.result = await w.transliterate_wasm(${JSON.stringify(TEXT)}, 'Normal', 'Devanagari');
  } catch (error) {
    out.error = String(error && error.message);
  }
  return out;`;
const WASM_REPORT = wasmReport();
/** What the `lipilekhika/effect` consumer reports (`e`, `ew` of `lipilekhika/effect/wasm`) */
const EFFECT_REPORT = `
  const out = {};
  try {
    const text = ${JSON.stringify(TEXT)};
    out.result = Effect.runSync(e.transliterate(text, 'Normal', 'Devanagari'));
    out.wasm = await Effect.runPromise(ew.transliterate_wasm(text, 'Normal', 'Devanagari'));
    const program = Effect.gen(function* () {
      return yield* (yield* e.Transliterator).transliterate(text, 'Normal', 'Devanagari');
    });
    out.service = await Effect.runPromise(program.pipe(Effect.provide(ew.WasmLayer)));
    out.typing = Effect.runSync(et.getScriptInputTexts('ITRANS')).includes('R^i');
    out.caught = Effect.runSync(e.transliterate(text, 'Normal', 'x').pipe(
      Effect.catchTag('InvalidScriptError', (error) => Effect.succeed(error._tag))));
  } catch (error) {
    out.error = String(error && error.message);
  }
  return out;`;
/** a bundle with code of `effect` in it (its type ids, eg. `~effect/Fiber`) or an import of it */
const EFFECT_CODE =
  /~effect\/|(?:from\s*|\bimport\s*\(?\s*|require\(\s*)["']effect(?:\/[^"']*)?["']/;
const effectInBundle = (dir) =>
  readdirSync(dir).find(
    (f) => /\.(c|m)?js$/.test(f) && EFFECT_CODE.test(readFileSync(path.join(dir, f), 'utf8'))
  );
const asResponse = (body) => body.replace(/return out;$/, 'return Response.json(out);');

/** The consumers: `node` (`lipilekhika/node`), `wasm` (`lipilekhika/wasm`), `wasm-root` */
const KINDS = {
  node: { specifier: 'lipilekhika/node', ns: 'm', body: NODE_REPORT, file: 'entry' },
  wasm: { specifier: 'lipilekhika/wasm', ns: 'w', body: WASM_REPORT, file: 'wasm' },
  'wasm-root': { specifier: 'lipilekhika', ns: 'w', body: WASM_REPORT, file: 'wasm-root' },
  effect: {
    specifier: 'lipilekhika/effect',
    ns: 'e',
    head: "import { Effect } from 'effect';\nimport * as ew from 'lipilekhika/effect/wasm';\nimport * as et from 'lipilekhika/effect/typing';\n",
    body: EFFECT_REPORT,
    file: 'effect',
    importOnly: true
  }
};
const esmEntry = ({
  specifier,
  ns,
  body,
  head = ''
}) => `${head}import * as ${ns} from '${specifier}';
async function report() {${body}
}
report().then((out) => console.log('REPORT ' + JSON.stringify(out)));
`;
const cjsEntry = ({ specifier, ns, body }) => `const ${ns} = require('${specifier}');
async function report() {${body}
}
report().then((out) => console.log('REPORT ' + JSON.stringify(out)));
`;

/** A route of a server framework (`GET`, answers the report as JSON) */
const route = ({ specifier, ns, body }, head = '') => `${head}import * as ${ns} from '${specifier}';
export const dynamic = 'force-dynamic';
export async function GET() {${asResponse(body)}
}
`;
/** The Next.js routes: `lipilekhika/node` alone in `/api/t` (traced alone), WASM, edge runtime */
const NEXT_ROUTES = {
  t: route(KINDS.node),
  wasm: route(KINDS.wasm),
  'wasm-root': route(KINDS['wasm-root']),
  // `edge-light`: `wasm.edge-light.mjs`, which imports `../lipilekhika.wasm?module`
  'edge-wasm': route(KINDS.wasm, "export const runtime = 'edge';\n"),
  'edge-slim': `export const runtime = 'edge';
import * as w from 'lipilekhika/wasm/slim';
import wasmModule from 'lipilekhika/lipilekhika.wasm?module';
export const dynamic = 'force-dynamic';
export async function GET() {${asResponse(wasmReport('\n    await w.initWasm(wasmModule);'))}
}
`
};
const NITRO_ROUTE = ({ specifier, ns, body }) => `import * as ${ns} from '${specifier}';
export default defineEventHandler(async () => {${body}
});
`;
const SVELTEKIT_ROUTE = ({ specifier, ns, body }) => `import * as ${ns} from '${specifier}';
export async function GET() {${asResponse(body)}
}
`;
/** the routes of SvelteKit and Nitro: path -> kind */
const SERVER_ROUTES = { t: 'node', wasm: 'wasm', 'wasm-root': 'wasm-root' };
const SVELTEKIT_CONFIG = (adapter) => `import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '@sveltejs/adapter-${adapter}';
export default {
  plugins: [sveltekit({ adapter: adapter(${adapter === 'vercel' ? "{ runtime: 'nodejs22.x' }" : ''}) })]
};
`;
const SVELTEKIT_HTML =
  '<!doctype html><html><head>%sveltekit.head%</head><body><div>%sveltekit.body%</div></body></html>\n';

// Netlify Functions: `export default` (v2) and `exports.handler` (v1)
const NETLIFY_V2 = ({ specifier, ns, body }) => `import * as ${ns} from '${specifier}';
export default async () => {${asResponse(body)}
};
`;
const NETLIFY_V1 = ({ specifier, ns, body }) => `const ${ns} = require('${specifier}');
exports.handler = async () => {${body.replace(
  /return out;$/,
  'return { statusCode: 200, body: JSON.stringify(out) };'
)}
};
`;
/** Packages one function with Netlify's bundler (as a directory), prints its result as JSON */
const NETLIFY_ZIP = `import { zipFunctions } from '@netlify/zip-it-and-ship-it';
const [src, dest, base, config] = process.argv.slice(2);
const [result] = await zipFunctions([src], dest, {
  basePath: base,
  repositoryRoot: base,
  archiveFormat: 'none',
  config: { '*': JSON.parse(config) }
});
console.log('RESULT ' + JSON.stringify(result));
`;
/** Runs a packaged Netlify function (v1 or v2) as the platform calls it, prints its report */
const NETLIFY_RUN = `import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const [file, version] = process.argv.slice(2);
const body =
  version === '2'
    ? await (await (await import(pathToFileURL(file).href)).default(new Request('http://localhost/'), {})).text()
    : (await createRequire(import.meta.url)(file).handler({}, {})).body;
console.log('REPORT ' + body);
`;
/**
 * Runs a Vercel function (Build Output API, `.vc-config.json`) as its launcher does (`fetch`), for
 * each route: prints `REPORT <route> <body>`
 */
const VERCEL_RUN = `import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [funcDir, ...routes] = process.argv.slice(2);
const config = JSON.parse(readFileSync(path.join(funcDir, '.vc-config.json'), 'utf8'));
process.chdir(funcDir);
const mod = await import(pathToFileURL(path.join(funcDir, config.handler)).href);
for (const route of routes) {
  const res = await mod.default.fetch(new Request('http://localhost' + route));
  console.log('REPORT ' + route + ' ' + (await res.text()));
}
`;
/** The `.node` files `@vercel/nft` traces from a file, as JSON */
const NFT_TRACE = `import { nodeFileTrace } from '@vercel/nft';
const [file, base] = process.argv.slice(2);
const { fileList } = await nodeFileTrace([file], { base });
console.log('TRACED ' + JSON.stringify([...fileList].filter((f) => f.endsWith('.node'))));
`;

const ROLLUP_CONFIG = `import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import path from 'node:path';
const { INPUT, FORMAT, EXT } = process.env;
export default {
  input: INPUT,
  plugins: [nodeResolve({ exportConditions: ['node'], preferBuiltins: true }), commonjs()],
  external: (id) => id.startsWith('node:'),
  output: {
    dir: path.join('out', 'rollup-' + FORMAT + '-' + path.basename(INPUT)),
    format: FORMAT,
    entryFileNames: '[name].' + EXT,
    chunkFileNames: '[name]-[hash].' + EXT
  }
};
`;
// the package bundled into the output (`ssr.noExternal`), or kept external (Vite's default)
const VITE_CONFIG = `import { defineConfig } from 'vite';
const { VITE_INPUT, VITE_FORMAT, VITE_OUT, VITE_EXT, VITE_EXTERNAL } = process.env;
export default defineConfig({
  ssr: VITE_EXTERNAL ? {} : { noExternal: true },
  build: {
    ssr: VITE_INPUT,
    outDir: VITE_OUT,
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        format: VITE_FORMAT,
        entryFileNames: '[name].' + VITE_EXT,
        chunkFileNames: '[name]-[hash].' + VITE_EXT
      }
    }
  }
});
`;
// CommonJS (`main.js`), or an ES module (`main.mjs`); minified with Terser (the magic comments
// `webpackIgnore` and the dynamic imports must survive it)
const WEBPACK_CONFIG = `module.exports = (env) => ({
  mode: 'production',
  target: 'node',
  entry: env.entry,
  output: env.esm
    ? { path: env.out, filename: 'main.mjs', module: true, chunkFormat: 'module', library: { type: 'module' } }
    : { path: env.out, filename: 'main.js', library: { type: 'commonjs2' } },
  experiments: env.esm ? { outputModule: true } : {},
  optimization: { minimize: Boolean(env.minify) }
});
`;

// --- processes ---

/** Runs a command without blocking (the checks run in parallel), resolves with its output */
function exec(command, args, cwd, env = {}, timeoutMs = 10 * 60_000) {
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

function runOrThrow(command, args, cwd) {
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', shell: IS_WINDOWS });
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${res.status})`);
}

const has = (command) => spawnSync(command, ['--version'], { shell: IS_WINDOWS }).status === 0;
const bin = (app, name) =>
  path.join(app, 'node_modules', '.bin', IS_WINDOWS ? `${name}.cmd` : name);
const indent = (text) => text.replace(/^/gm, '        ');
const tail = (text, lines = 25) => text.split('\n').slice(-lines).join('\n');
const idOf = (label) => label.replace(/\W+/g, '-');
/**
 * A deployment copied as it is deployed: symlinks as they are (Turbopack links its external
 * packages relatively in `.next/node_modules`; resolved, they would point back into the project)
 */
const COPY = { recursive: true, verbatimSymlinks: true };

/** The first `.func` directory (not a link to one) of a Vercel Build Output API `functions` dir */
function findVercelFunction(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name.endsWith('.func')) return full;
    const found = findVercelFunction(full);
    if (found) return found;
  }
  return null;
}

/** The names of the package's binaries (`index.*.node`) in a deployment (links not followed) */
function deployedBinaries(dir) {
  const found = new Set();
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (
        entry.isFile() &&
        /^index\..+\.node$/.test(entry.name) &&
        full.includes('lipilekhika')
      ) {
        found.add(entry.name);
      }
    }
  };
  walk(dir);
  return found;
}

/** Runs `tasks` (functions returning promises), at most `limit` at a time, in order of results */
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

/** ports given out: servers start in parallel, a closed port could be handed out again */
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
        resolve(String(port));
      });
    });
  });

/** The report a consumer printed (`REPORT {json}`), or why there is none */
function parseReport({ ok, output }) {
  const line = output.split('\n').find((l) => l.startsWith('REPORT '));
  if (!ok || !line) return { loadError: tail(output) || 'no report' };
  try {
    return JSON.parse(line.slice('REPORT '.length));
  } catch {
    return { loadError: tail(output) };
  }
}

/** The reports of `VERCEL_RUN` (`REPORT <route> {json}`), by route */
function parseRouteReports({ ok, output }, routes) {
  const reports = {};
  for (const r of routes) {
    const line = output.split('\n').find((l) => l.startsWith(`REPORT ${r} `));
    try {
      reports[r] = line ? JSON.parse(line.slice(`REPORT ${r} `.length)) : null;
    } catch {
      reports[r] = null;
    }
    reports[r] ??= { loadError: `${ok ? '' : 'failed: '}${tail(output)}` };
  }
  return reports;
}

/** Runs a built file, returns its report */
const runReport = async (file, env = {}) =>
  parseReport(await exec(process.execPath, [file], path.dirname(file), env, 60_000));

/** Starts a built server, fetches each of its routes, returns their reports by route */
async function serverReports(server, cwd, routes, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [server], {
    cwd,
    env: {
      ...process.env,
      ...env,
      PORT: port,
      NITRO_PORT: port,
      HOST: '127.0.0.1',
      HOSTNAME: '127.0.0.1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const get = async (r) => {
    const res = await fetch(`http://127.0.0.1:${port}${r}`);
    const body = await res.text();
    try {
      return JSON.parse(body);
    } catch {
      return { loadError: `HTTP ${res.status}: ${tail(body, 10)}\n${tail(output)}` };
    }
  };
  try {
    const reports = {};
    const deadline = Date.now() + 60_000;
    // wait for the server with the first route
    while (Date.now() < deadline && child.exitCode === null && !reports[routes[0]]) {
      try {
        reports[routes[0]] = await get(routes[0]);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    for (const r of routes) {
      if (!reports[r] && reports[routes[0]]) {
        reports[r] = await get(r).catch((error) => ({ loadError: `${error}\n${tail(output)}` }));
      }
      reports[r] ??= { loadError: `server did not answer\n${tail(output)}` };
    }
    return reports;
  } finally {
    child.kill();
  }
}

// --- results ---

let failed = 0;
const pass = (label, note) => ({ label, ok: true, note });
const failure = (label, detail) => ({ label, ok: false, detail });
function print(results) {
  for (const r of results.flat(Infinity).filter(Boolean)) {
    if (r.ok) console.log(`  ok  ${r.label}${r.note ? ` (${r.note})` : ''}`);
    else {
      failed++;
      console.log(`  FAIL ${r.label}\n${indent(r.detail)}`);
    }
  }
}

/** The report of a working native binding (transliteration and typing), or why not */
const nativeProblem = (r) =>
  r.loadError
    ? `failed to load:\n${r.loadError}`
    : r.native !== true || r.result !== EXPECTED || r.typed !== EXPECTED
      ? `native: ${JSON.stringify(r)}`
      : null;
/** The report of a working WASM consumer, or why not */
const wasmProblem = (r) =>
  r.loadError
    ? `failed to load:\n${r.loadError}`
    : r.result !== EXPECTED
      ? `wasm: ${JSON.stringify(r)}`
      : null;

/**
 * A deployment's result: native (ok), or for a known exception (`required` false) the missing
 * binary error after it built and loaded (ok, with `known`)
 */
function deploymentResult(label, report, required, known, note) {
  const problem = nativeProblem(report);
  if (!problem) return pass(label, note);
  if (!required && report.error?.includes(MISSING)) return pass(label, known);
  return failure(label, problem);
}
const effectResult = (label, report) => {
  const ok =
    report.result === EXPECTED &&
    report.wasm === EXPECTED &&
    report.service === EXPECTED &&
    report.caught === 'InvalidScriptError' &&
    report.typing === true;
  return ok ? pass(label, 'pure JS, WASM, typed errors') : failure(label, JSON.stringify(report));
};
const wasmResult = (label, report, note) => {
  const problem = wasmProblem(report);
  return problem ? failure(label, problem) : pass(label, note);
};
/** Every binary the package ships is in the deployment (a release ships one per platform) */
function binariesResult(label, deployed, shipped) {
  const found = deployedBinaries(deployed);
  const missing = shipped.filter((b) => !found.has(b));
  return missing.length === 0
    ? pass(`${label}: binaries`, `${shipped.length} of ${shipped.length} deployed`)
    : failure(`${label}: binaries`, `not deployed: ${missing.join(', ')}`);
}

/**
 * A `lipilekhika/node` bundle, run with the package hidden: out of the box the native binary (if
 * listed in `NATIVE_OUT_OF_THE_BOX`) or the missing binary error; native with the path env var;
 * the JS engine with the fallback
 */
async function checkNodeBundle(label, file, binaryPath) {
  const plain = await runReport(file);
  if (plain.loadError) return failure(label, `failed to load:\n${plain.loadError}`);
  const expectNative = NATIVE_OUT_OF_THE_BOX.has(label);
  if (expectNative) {
    const problem = nativeProblem(plain);
    if (problem) return failure(label, `out of the box (native expected): ${problem}`);
  } else if (plain.native !== false || !plain.error?.includes(MISSING)) {
    return failure(label, `out of the box (missing binary expected): ${JSON.stringify(plain)}`);
  }

  const problem = nativeProblem(
    await runReport(file, { LIPILEKHIKA_NATIVE_LIBRARY_PATH: binaryPath })
  );
  if (problem) return failure(label, `with LIPILEKHIKA_NATIVE_LIBRARY_PATH: ${problem}`);

  const fallback = await runReport(file, {
    LIPILEKHIKA_NATIVE_LIBRARY_PATH: path.join(os.tmpdir(), 'nonexistent', 'lipilekhika.node'),
    LIPILEKHIKA_NATIVE_FALLBACK: 'js'
  });
  if (fallback.loadError || fallback.native !== false || fallback.result !== EXPECTED) {
    return failure(label, `with the JS fallback: ${JSON.stringify(fallback)}`);
  }
  return pass(label, expectNative ? 'native out of the box' : 'no binary found, as expected');
}

/** The single `.js` / `.mjs` / `.cjs` entry file a bundler wrote into `dir` */
function builtFile(dir, name) {
  const files = readdirSync(dir);
  const file =
    files.find((f) => /^(.*)\.(c|m)?js$/.exec(f)?.[1] === name) ??
    files.find((f) => f.startsWith(name) && /\.(c|m)?js$/.test(f));
  if (!file) throw new Error(`no ${name}.* in ${dir}: ${files.join(', ')}`);
  return path.join(dir, file);
}

// --- the checks ---

/** `{ label, kind, build: () => Promise<file | { error }> }` per bundle */
function bundlerChecks(app, hasBun) {
  const out = (name) => path.join(app, 'out', name);
  const build = async (command, args, outDir, name, env = {}) => {
    const res = await exec(command, args, app, env);
    if (!res.ok) return { error: tail(res.output) };
    try {
      return builtFile(outDir, name);
    } catch (error) {
      return { error: error.message };
    }
  };
  const checks = [];
  for (const [kind, { file: name }] of Object.entries(KINDS)) {
    const esm = path.join(app, `${name}.mjs`);
    const cjs = path.join(app, `${name}.cjs`);
    // `lipilekhika/node` keeps the labels it always had (`--only` of the release workflow)
    const what = kind === 'node' ? '' : ` ${KINDS[kind].specifier}`;
    const add = (label, run) => checks.push({ label, kind, build: run });
    for (const [format, entry, ext] of [
      ['esm', esm, 'mjs'],
      ['cjs', esm, 'cjs'],
      ['cjs', cjs, 'cjs'],
      // the CommonJS build in ES module output: no `__dirname` there (it threw as it was loaded)
      ['esm', cjs, 'mjs']
    ]) {
      const from = entry === esm ? 'import' : 'require';
      // `lipilekhika/effect*` are ES modules (as `effect` is)
      if (from === 'require' && KINDS[kind].importOnly) continue;
      const id = `${kind}-${from}-${format}`;
      const esbuildArgs = (outDir, splitting) => [
        entry,
        '--bundle',
        '--platform=node',
        `--format=${format}`,
        ...(splitting ? ['--splitting'] : []),
        // what esbuild users add so that `require` works in ES module output
        ...(format === 'esm' && entry === cjs
          ? [
              "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
            ]
          : []),
        `--outdir=${outDir}`,
        `--out-extension:.js=.${ext}`
      ];
      add(`esbuild${what} ${from} -> ${format}`, () =>
        build(
          bin(app, 'esbuild'),
          esbuildArgs(out(`esbuild-${id}`), format === 'esm'),
          out(`esbuild-${id}`),
          name
        )
      );
      add(`rollup${what} ${from} -> ${format}`, () =>
        build(
          bin(app, 'rollup'),
          [
            '-c',
            'rollup.config.mjs',
            '--environment',
            `INPUT:${entry},FORMAT:${format},EXT:${ext}`
          ],
          out(`rollup-${format}-${path.basename(entry)}`),
          name
        )
      );
      add(`rolldown${what} ${from} -> ${format}`, () =>
        build(
          bin(app, 'rolldown'),
          [
            entry,
            '--platform',
            'node',
            '--format',
            format,
            '--dir',
            out(`rolldown-${id}`),
            '--entry-file-names',
            `[name].${ext}`,
            '--chunk-file-names',
            `[name]-[hash].${ext}`
          ],
          out(`rolldown-${id}`),
          name
        )
      );
      add(`vite ssr (bundled)${what} ${from} -> ${format}`, () =>
        build(
          bin(app, 'vite'),
          ['build', '--config', 'vite.config.mjs', '--logLevel', 'error'],
          out(`vite-${id}`),
          name,
          { VITE_INPUT: entry, VITE_FORMAT: format, VITE_OUT: out(`vite-${id}`), VITE_EXT: ext }
        )
      );
      if (format === 'cjs') {
        for (const minify of [false, true]) {
          const variant = minify ? ' (minified)' : '';
          const dir = out(`webpack${minify ? '-min' : ''}-${id}`);
          add(`webpack${variant}${what} ${from} -> cjs`, () =>
            build(
              bin(app, 'webpack'),
              [
                '--config',
                'webpack.config.cjs',
                '--env',
                `entry=${entry}`,
                '--env',
                `out=${dir}`,
                ...(minify ? ['--env', 'minify'] : [])
              ],
              dir,
              'main'
            )
          );
        }
      }
      if (format === 'esm' && entry === esm) {
        // ES module output (`output.module`)
        add(`webpack${what} import -> esm`, () =>
          build(
            bin(app, 'webpack'),
            [
              '--config',
              'webpack.config.cjs',
              '--env',
              `entry=${entry}`,
              '--env',
              `out=${out(`webpack-${id}`)}`,
              '--env',
              'esm'
            ],
            out(`webpack-${id}`),
            'main'
          )
        );
        // one ES module file (no code splitting), as AWS CDK, Lambda and CLI tools bundle
        add(`esbuild (single file)${what} import -> esm`, () =>
          build(
            bin(app, 'esbuild'),
            esbuildArgs(out(`esbuild-single-${id}`), false),
            out(`esbuild-single-${id}`),
            name
          )
        );
      }
      if (hasBun) {
        const bunArgs = (outDir, splitting) => [
          'build',
          entry,
          '--target=node',
          `--format=${format}`,
          `--outdir=${outDir}`,
          `--entry-naming=[name].${ext}`,
          ...(splitting ? ['--splitting'] : [])
        ];
        add(`bun build${what} ${from} -> ${format}`, () =>
          build('bun', bunArgs(out(`bun-${id}`), format === 'esm'), out(`bun-${id}`), name)
        );
        if (format === 'esm' && entry === esm) {
          add(`bun build (single file)${what} import -> esm`, () =>
            build('bun', bunArgs(out(`bun-single-${id}`), false), out(`bun-single-${id}`), name)
          );
        }
      }
    }
  }
  return checks;
}

/**
 * The reports of a deployment's routes: `lipilekhika/node` (`node`, the native binary, or for a
 * known exception the missing binary error) and every WASM route
 */
function routeResults(label, reports, kinds, { required, known, note } = {}) {
  return Object.entries(kinds).map(([r, kind]) =>
    kind === 'node'
      ? deploymentResult(label, reports[r], required, known, note)
      : wasmResult(`${label} ${r}`, reports[r])
  );
}

/**
 * The deployments, `{ label, build: () => Promise<step> }`. A step is a result (or results: a
 * failed build, or a check run in place), or `{ run: () => Promise<results> }`: a deployed copy,
 * run once the project's package is hidden. Each `lane` is built in order (they share a project),
 * the lanes in parallel
 */
function deploymentLanes(app, tmp, shipped) {
  const lanes = [];

  // Vite SSR keeps dependencies external by default: the package is loaded from node_modules (run
  // where it is installed, as deployed)
  lanes.push([
    {
      label: 'vite ssr (external) import -> esm',
      build: async (label) => {
        const outDir = path.join(app, 'out', 'vite-external');
        const res = await exec(
          bin(app, 'vite'),
          ['build', '--config', 'vite.config.mjs', '--logLevel', 'error'],
          app,
          {
            VITE_INPUT: path.join(app, 'entry.mjs'),
            VITE_FORMAT: 'esm',
            VITE_OUT: outDir,
            VITE_EXT: 'mjs',
            VITE_EXTERNAL: '1'
          }
        );
        if (!res.ok) return failure(label, `build failed:\n${tail(res.output)}`);
        return deploymentResult(label, await runReport(builtFile(outDir, 'entry')), true);
      }
    }
  ]);

  // Next.js standalone output. Next.js bundles the package into its server code (webpack writes the
  // build machine's path for `import.meta.url`), so out of the box the binary is not found where it
  // is deployed (known; the build must still succeed). The config of the docs
  // (`serverExternalPackages` + `outputFileTracingIncludes`) must work with webpack and Turbopack,
  // also in a monorepo (`node_modules` above the Next.js project). The WASM routes and the edge
  // routes must always work
  lanes.push(
    [
      ['next (webpack) standalone', ['build', '--webpack'], false, false, false],
      ['next (webpack) standalone + docs config', ['build', '--webpack'], false, true, true],
      ['next (turbopack) standalone + docs config', ['build'], false, true, true],
      [
        'next (webpack) monorepo standalone + docs config',
        ['build', '--webpack'],
        true,
        true,
        true
      ],
      ['next (turbopack) monorepo standalone + docs config', ['build'], true, true, true],
      ['next (turbopack) standalone', ['build'], false, false, false]
    ].map(([label, args, nested, config, required]) => ({
      label,
      build: () =>
        nextDeployment(app, tmp, shipped, {
          label,
          args,
          nested,
          include: config
            ? `${nested ? '../node_modules' : './node_modules'}/lipilekhika/dist/native/**`
            : null,
          required,
          known: 'builds; binary not traced without the config of the docs, known'
        })
    }))
  );

  // SvelteKit (`lipilekhika` in the app's `dependencies`, as a user has it). adapter-vercel traces
  // the function's files with nft (the setup that broke): run as Vercel's launcher does, from a copy.
  // adapter-node keeps dependencies external: run where `node_modules` is installed
  const routes = Object.keys(SERVER_ROUTES).map((r) => `/api/${r}`);
  const kinds = Object.fromEntries(Object.entries(SERVER_ROUTES).map(([r, k]) => [`/api/${r}`, k]));
  for (const adapter of ['vercel', 'node']) {
    const label = `sveltekit (adapter-${adapter})`;
    lanes.push([
      {
        label,
        build: async () => {
          const skApp = path.join(app, `sveltekit-${adapter}`);
          writeFileSync(
            path.join(mkdirP(skApp), 'package.json'),
            '{ "private": true, "type": "module", "dependencies": { "lipilekhika": "*" } }\n'
          );
          writeFileSync(path.join(skApp, 'vite.config.js'), SVELTEKIT_CONFIG(adapter));
          writeFileSync(path.join(mkdirP(skApp, 'src'), 'app.html'), SVELTEKIT_HTML);
          for (const [r, kind] of Object.entries(SERVER_ROUTES)) {
            writeFileSync(
              path.join(mkdirP(skApp, 'src', 'routes', 'api', r), '+server.js'),
              SVELTEKIT_ROUTE(KINDS[kind])
            );
          }
          const res = await exec(bin(app, 'vite'), ['build'], skApp);
          if (!res.ok) return failure(label, `build failed:\n${tail(res.output)}`);
          if (adapter === 'node') {
            const server = path.join(skApp, 'build', 'index.js');
            return routeResults(label, await serverReports(server, skApp, routes), kinds, {
              required: true
            });
          }
          const functions = path.join(skApp, '.vercel', 'output', 'functions');
          const func = findVercelFunction(functions);
          if (!func) return failure(label, `no function in ${functions}`);
          const deployed = path.join(tmp, `deploy-${idOf(label)}`);
          cpSync(func, deployed, COPY);
          return {
            run: async () => [
              ...routeResults(
                label,
                parseRouteReports(
                  await exec(
                    process.execPath,
                    [path.join(app, 'vercel_run.mjs'), deployed, ...routes],
                    deployed
                  ),
                  routes
                ),
                kinds,
                { required: true }
              ),
              binariesResult(label, deployed, shipped)
            ]
          };
        }
      }
    ]);
  }

  // Netlify Functions, packaged by Netlify's bundler (zip-it-and-ship-it) as a directory, copied
  // out of the project. `export default` functions are always traced (nft), `handler` ones with the
  // configured `node_bundler`: esbuild bundles the package, so it needs `external_node_modules`
  // (`lipilekhika/node`; the WASM entries are bundled with their embedded module)
  for (const [label, file, source, kind, config, required] of [
    ['netlify function (export default)', 'fn.mjs', NETLIFY_V2, 'node', {}, true],
    ['netlify function (handler)', 'fn.js', NETLIFY_V1, 'node', {}, true],
    [
      'netlify function (handler, esbuild + external_node_modules)',
      'fn.js',
      NETLIFY_V1,
      'node',
      { nodeBundler: 'esbuild', externalNodeModules: ['lipilekhika'] },
      true
    ],
    [
      'netlify function (handler, esbuild)',
      'fn.js',
      NETLIFY_V1,
      'node',
      { nodeBundler: 'esbuild' },
      false
    ],
    ['netlify function lipilekhika/wasm (export default)', 'fn.mjs', NETLIFY_V2, 'wasm', {}, true],
    [
      'netlify function lipilekhika/wasm (handler, esbuild)',
      'fn.js',
      NETLIFY_V1,
      'wasm',
      { nodeBundler: 'esbuild' },
      true
    ],
    [
      'netlify function lipilekhika (handler, esbuild)',
      'fn.js',
      NETLIFY_V1,
      'wasm-root',
      { nodeBundler: 'esbuild' },
      true
    ]
  ]) {
    lanes.push([
      {
        label,
        build: async () => {
          const id = idOf(label);
          const functions = mkdirP(app, `netlify-${id}`, 'functions');
          writeFileSync(path.join(functions, file), source(KINDS[kind]));
          const out = mkdirP(app, 'out', id);
          const res = await exec(
            process.execPath,
            ['netlify_zip.mjs', functions, out, app, JSON.stringify(config)],
            app
          );
          const line = res.output.split('\n').find((l) => l.startsWith('RESULT '));
          if (!res.ok || !line) return failure(label, `packaging failed:\n${tail(res.output)}`);
          const result = JSON.parse(line.slice('RESULT '.length));
          const deployed = path.join(tmp, `deploy-${id}`);
          cpSync(out, deployed, COPY);
          const fnDir = path.join(deployed, path.basename(result.path));
          const entry =
            result.runtimeAPIVersion === 2
              ? path.join(fnDir, path.relative(app, result.mainFile))
              : path.join(fnDir, result.entryFilename);
          const note = `bundler ${result.bundler}`;
          return {
            run: async () => {
              const report = parseReport(
                await exec(
                  process.execPath,
                  [path.join(app, 'netlify_run.mjs'), entry, String(result.runtimeAPIVersion)],
                  fnDir
                )
              );
              if (kind !== 'node') return wasmResult(label, report, note);
              return [
                deploymentResult(
                  label,
                  report,
                  required,
                  'loads; binary not packaged without external_node_modules, known',
                  note
                ),
                required && binariesResult(label, fnDir, shipped)
              ];
            }
          };
        }
      }
    ]);
  }

  // Nitro (Nuxt's server, node-server preset): node_modules traced into `.output`
  lanes.push([
    {
      label: 'nitro (node-server) .output',
      build: async (label) => {
        const nitroApp = path.join(app, 'nitro-app');
        writeFileSync(path.join(mkdirP(nitroApp), 'nitro.config.mjs'), 'export default {};\n');
        for (const [r, kind] of Object.entries(SERVER_ROUTES)) {
          writeFileSync(path.join(mkdirP(nitroApp, 'routes'), `${r}.js`), NITRO_ROUTE(KINDS[kind]));
        }
        const res = await exec(bin(app, 'nitropack'), ['build'], nitroApp, {
          NITRO_PRESET: 'node-server'
        });
        if (!res.ok) return failure(label, `build failed:\n${tail(res.output)}`);
        const deployed = path.join(tmp, 'deploy-nitro');
        cpSync(path.join(nitroApp, '.output'), deployed, COPY);
        const server = path.join(deployed, 'server', 'index.mjs');
        const nitroRoutes = Object.keys(SERVER_ROUTES).map((r) => `/${r}`);
        return {
          run: async () => [
            ...routeResults(
              label,
              await serverReports(server, deployed, nitroRoutes),
              Object.fromEntries(Object.entries(SERVER_ROUTES).map(([r, k]) => [`/${r}`, k])),
              { required: true }
            ),
            binariesResult(label, deployed, shipped)
          ]
        };
      }
    }
  ]);
  return lanes;
}

/** `mkdir -p` of the joined path, returns it */
function mkdirP(...parts) {
  const dir = path.join(...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A Next.js standalone build of `project` (or its `next-app` directory, `nested`) with the
 * routes of `NEXT_ROUTES`, `include` the binaries' path for `outputFileTracingIncludes` (with
 * `serverExternalPackages`), or `null` for no config. Copied out of the project, its server is
 * run once the project's package is hidden
 */
async function nextDeployment(
  project,
  tmp,
  shipped,
  { label, args, nested, include, required, known }
) {
  const nextApp = nested ? path.join(project, 'next-app') : project;
  for (const r of Object.keys(NEXT_ROUTES)) mkdirP(nextApp, 'app', 'api', r);
  if (nested) writeFileSync(path.join(nextApp, 'package.json'), '{ "private": true }\n');
  const root = JSON.stringify(project);
  const extra = include
    ? `, serverExternalPackages: ['lipilekhika'], outputFileTracingIncludes: { '/**': ['${include}'] }`
    : '';
  writeFileSync(
    path.join(nextApp, 'next.config.mjs'),
    `export default { output: 'standalone', outputFileTracingRoot: ${root}, turbopack: { root: ${root} }${extra} };\n`
  );
  for (const [r, source] of Object.entries(NEXT_ROUTES)) {
    writeFileSync(path.join(nextApp, 'app', 'api', r, 'route.js'), source);
  }
  try {
    // the build itself must always succeed (it failed on `new URL('../native/', ...)`)
    const res = await exec(bin(project, 'next'), args, nextApp, { NEXT_TELEMETRY_DISABLED: '1' });
    if (!res.ok) return failure(label, `build failed:\n${tail(res.output)}`);
    const deployed = path.join(tmp, `deploy-${idOf(label)}`);
    cpSync(path.join(nextApp, '.next', 'standalone'), deployed, COPY);
    const server = path.join(deployed, nested ? 'next-app' : '', 'server.js');
    const routes = Object.keys(NEXT_ROUTES).map((r) => `/api/${r}`);
    return {
      run: async () => {
        const reports = await serverReports(server, path.dirname(server), routes, {
          NEXT_TELEMETRY_DISABLED: '1'
        });
        return [
          ...routeResults(
            label,
            reports,
            Object.fromEntries(
              Object.keys(NEXT_ROUTES).map((r) => [`/api/${r}`, r === 't' ? 'node' : 'wasm'])
            ),
            { required, known }
          ),
          required && binariesResult(label, deployed, shipped)
        ];
      }
    };
  } finally {
    // the next build starts from a project without this one's files
    for (const file of ['next.config.mjs', 'app', '.next']) {
      rmSync(path.join(nextApp, file), { recursive: true, force: true });
    }
  }
}

/**
 * pnpm's default layout (isolated: `node_modules/lipilekhika` links into `node_modules/.pnpm`),
 * in its own project `strict`: nft traces every binary of `lipilekhika/node`; Next.js standalone
 * with the config for pnpm (the `.pnpm` path, webpack and Turbopack) and the one of the docs
 * (Turbopack; with webpack its `node_modules/lipilekhika` directory hides the package's link: known,
 * the route fails to load)
 */
function strictPnpmLanes(strict, tmp, shipped) {
  const PNPM_INCLUDE = './node_modules/.pnpm/lipilekhika@*/node_modules/lipilekhika/dist/native/**';
  const DOCS_INCLUDE = './node_modules/lipilekhika/dist/native/**';
  const known = 'docs config: its node_modules/lipilekhika directory hides the pnpm link, known';
  return [
    [
      {
        label: 'pnpm strict: nft lipilekhika/node',
        build: async (label) => {
          const res = await exec(
            process.execPath,
            ['nft_trace.mjs', path.join(strict, 'trace_node.mjs'), strict],
            strict
          );
          const line = res.output.split('\n').find((l) => l.startsWith('TRACED '));
          if (!res.ok || !line) return failure(label, `trace failed:\n${tail(res.output)}`);
          const traced = new Set(
            JSON.parse(line.slice('TRACED '.length)).map((f) => path.basename(f))
          );
          const missing = shipped.filter((b) => !traced.has(b));
          return missing.length === 0
            ? pass(label, `${shipped.length} of ${shipped.length} binaries traced through .pnpm`)
            : failure(label, `not traced: ${missing.join(', ')}`);
        }
      }
    ],
    [
      [
        'pnpm strict: next (webpack) standalone + pnpm config',
        ['build', '--webpack'],
        PNPM_INCLUDE,
        true
      ],
      ['pnpm strict: next (turbopack) standalone + pnpm config', ['build'], PNPM_INCLUDE, true],
      ['pnpm strict: next (turbopack) standalone + docs config', ['build'], DOCS_INCLUDE, true],
      [
        'pnpm strict: next (webpack) standalone + docs config',
        ['build', '--webpack'],
        DOCS_INCLUDE,
        false
      ]
    ].map(([label, args, include, required]) => ({
      label,
      build: async () => {
        const step = await nextDeployment(strict, tmp, shipped, {
          label,
          args,
          nested: false,
          include,
          required: true,
          known
        });
        if (required || !step.run) return step;
        // known to fail: the route of `lipilekhika/node` does not load (`Cannot find module`)
        return {
          run: async () =>
            (await step.run()).map((r) =>
              r &&
              !r.ok &&
              r.label === label &&
              /Cannot find module|ERR_MODULE_NOT_FOUND/.test(r.detail)
                ? pass(label, known)
                : r &&
                    !r.ok &&
                    r.label.startsWith(`${label} `) &&
                    /Cannot find module|ERR_MODULE_NOT_FOUND/.test(r.detail)
                  ? pass(r.label, 'known, as the lipilekhika/node route')
                  : r
            )
        };
      }
    }))
  ];
}

/** Installs the tarball and the tools into `app` with Bun, pnpm or npm */
function install(pm, app, tarball) {
  const specs = [
    ...Object.entries(TOOLS).map(([name, version]) => `${name}@${version}`),
    `effect@${EFFECT_VERSION}`
  ];
  if (pm === 'bun') return runOrThrow('bun', ['add', '--no-summary', tarball, ...specs], app);
  if (pm === 'pnpm') {
    // the npm (hoisted) layout, like the other two: the tools resolve their own dependencies (the
    // isolated layout has its own checks, `strictPnpmLanes`)
    return runOrThrow(
      'pnpm',
      ['add', '--config.node-linker=hoisted', '--allow-build=esbuild', tarball, ...specs],
      app
    );
  }
  runOrThrow(
    'npm',
    ['install', '--no-audit', '--no-fund', '--loglevel=error', tarball, ...specs],
    app
  );
}

const hasBun = has('bun');
const pm = arg('--pm') ?? (hasBun ? 'bun' : 'npm');
const selected = (label) => !only || only.some((name) => label.startsWith(name));

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lipilekhika-bundlers-'));
/** renamed while the bundles and deployments run: `[from, to]` */
const hidden = [];
const restore = () => {
  for (const [from, to] of hidden.splice(0)) renameSync(to, from);
};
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
  writeFileSync(path.join(app, 'package.json'), '{ "private": true }\n');

  // the pnpm (isolated layout) project, installed while the main one is
  const strictSelected = selected('pnpm strict');
  const hasPnpm = strictSelected && has('pnpm');
  if (strictSelected && !hasPnpm && PNPM_STRICT_REQUIRED) {
    throw new Error('pnpm not found, and --pnpm-strict was given');
  }
  const strict = path.join(tmp, 'strict');
  let strictInstall = null;
  if (hasPnpm) {
    mkdirSync(strict);
    writeFileSync(path.join(strict, 'package.json'), '{ "private": true }\n');
    strictInstall = exec(
      'pnpm',
      ['add', tarball, ...Object.entries(STRICT_TOOLS).map(([n, v]) => `${n}@${v}`)],
      strict
    );
  }

  const started = Date.now();
  install(pm, app, tarball);
  console.log(`Installed with ${pm} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  if (strictInstall) {
    const res = await strictInstall;
    if (!res.ok) throw new Error(`pnpm (isolated layout) install failed:\n${tail(res.output)}`);
    writeFileSync(path.join(strict, 'nft_trace.mjs'), NFT_TRACE);
    writeFileSync(
      path.join(strict, 'trace_node.mjs'),
      `import { transliterate_node } from 'lipilekhika/node';\nexport const t = transliterate_node;\n`
    );
    console.log(
      `Installed with pnpm (isolated layout) in ${((Date.now() - started) / 1000).toFixed(1)} s`
    );
  } else if (strictSelected) {
    console.log('  --  pnpm not found: the pnpm (isolated layout) checks are skipped');
  }

  const packageDir = path.join(app, 'node_modules', 'lipilekhika');
  const nativeDir = path.join(packageDir, 'dist', 'native');
  const shipped = existsSync(nativeDir)
    ? readdirSync(nativeDir).filter((f) => f.endsWith('.node'))
    : [];
  // the binary this platform loads (for the env var check), copied out of the package: it is
  // hidden while the bundles run
  const hostBinary = shipped
    .map((f) => path.join(nativeDir, f))
    .find((f) => {
      try {
        process.dlopen({ exports: {} }, f);
        return true;
      } catch {
        return false;
      }
    });
  if (!hostBinary) throw new Error(`no native binary for this platform in ${nativeDir}`);
  const binaryPath = path.join(mkdirP(tmp, 'native'), path.basename(hostBinary));
  copyFileSync(hostBinary, binaryPath);

  for (const [kind, { file, importOnly }] of Object.entries(KINDS)) {
    writeFileSync(path.join(app, `${file}.mjs`), esmEntry(KINDS[kind]));
    if (!importOnly) writeFileSync(path.join(app, `${file}.cjs`), cjsEntry(KINDS[kind]));
  }
  for (const [file, content] of [
    ['rollup.config.mjs', ROLLUP_CONFIG],
    ['vite.config.mjs', VITE_CONFIG],
    ['webpack.config.cjs', WEBPACK_CONFIG],
    ['netlify_zip.mjs', NETLIFY_ZIP],
    ['netlify_run.mjs', NETLIFY_RUN],
    ['vercel_run.mjs', VERCEL_RUN]
  ]) {
    writeFileSync(path.join(app, file), content);
  }

  // builds: the deployment lanes first (the long ones), then every bundle
  const bundlers = bundlerChecks(app, hasBun).filter((c) => selected(c.label));
  const lanes = [
    ...deploymentLanes(app, tmp, shipped),
    ...(hasPnpm ? strictPnpmLanes(strict, tmp, shipped) : [])
  ]
    .map((lane) => lane.filter((c) => selected(c.label)))
    .filter((lane) => lane.length > 0);
  console.log(
    `Building ${bundlers.length} bundles and ${lanes.flat().length} deployments (${CONCURRENCY} at a time)`
  );
  const buildStarted = Date.now();
  const built = await pool(
    [
      ...lanes.map((lane) => async () => {
        const done = [];
        for (const { label, build } of lane) {
          let step;
          try {
            step = await build(label);
          } catch (error) {
            step = failure(label, `failed:\n${error.stack ?? error}`);
          }
          done.push({ label, step });
        }
        return done;
      }),
      ...bundlers.map((check) => async () => ({ check, file: await check.build() }))
    ],
    CONCURRENCY
  );
  const steps = built.slice(0, lanes.length).flat();
  const bundles = built.slice(lanes.length);
  console.log(`Built in ${((Date.now() - buildStarted) / 1000).toFixed(1)} s`);

  // every bundle and deployed copy, all at once with the project's package hidden: a build can
  // have the project's absolute path in it (webpack writes the path of `import.meta.url`), which
  // would find it here and pass where a real deployment fails
  const toHide = [[packageDir, `${packageDir}.hidden`]];
  if (hasPnpm)
    toHide.push([path.join(strict, 'node_modules'), path.join(strict, 'node_modules.hidden')]);
  for (const [from, to] of toHide) {
    renameSync(from, to);
    hidden.push([from, to]);
  }
  const runStarted = Date.now();
  let bundleResults;
  try {
    const deployedRuns = steps.filter((s) => s.step?.run);
    [bundleResults] = await Promise.all([
      pool(
        bundles.map(({ check, file }) => async () => {
          if (typeof file !== 'string') return failure(check.label, `build failed:\n${file.error}`);
          if (check.kind === 'effect') return effectResult(check.label, await runReport(file));
          const leak = effectInBundle(path.dirname(file));
          if (leak) return failure(check.label, `effect is in the bundle (${leak})`);
          if (check.kind === 'node') return checkNodeBundle(check.label, file, binaryPath);
          return wasmResult(check.label, await runReport(file), 'embedded module, bundled');
        }),
        CONCURRENCY * 2
      ),
      Promise.all(
        deployedRuns.map(async (s) => {
          try {
            s.step = await s.step.run();
          } catch (error) {
            s.step = failure(s.label, `failed:\n${error.stack ?? error}`);
          }
        })
      )
    ]);
  } finally {
    restore();
  }
  console.log(
    `Bundlers (the package in the output, run with the package hidden; ran in ${((Date.now() - runStarted) / 1000).toFixed(1)} s)`
  );
  print(bundleResults);
  console.log('Deployments (the native binary must work, and the WASM routes)');
  print(steps.map((s) => s.step));
} finally {
  restore();
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`bundler check failed (${failed})`);
  process.exit(1);
}
console.log('bundler check passed');
