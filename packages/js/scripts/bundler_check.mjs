// Checks `lipilekhika/node` the way it is used through bundlers and server frameworks: packs the
// package (or takes a packed tarball), installs it with every tool in one temp project, builds a
// consumer (`import` and `require`) with each and runs what was built.
//
// - bundlers that put the package into the output (esbuild, Rollup, Rolldown, webpack, Vite SSR,
//   Bun; `import` and `require`, ESM and CommonJS output): the build succeeds and the output loads
//   without throwing. Out of the box it uses the native binary (where the bundler kept a path to the
//   package) or fails with "Missing native Lipilekhika binary"; with `LIPILEKHIKA_NATIVE_LIBRARY_PATH`
//   it uses the native binary, with `LIPILEKHIKA_NATIVE_FALLBACK=js` and no binary the JS engine
// - deployments (Vite SSR and SvelteKit adapter-node, run where `node_modules` is installed; Next.js
//   standalone, SvelteKit adapter-vercel, Netlify Functions and Nitro, copied out of the project and
//   run with the project's binaries hidden, as on a server that only has the deployment): the
//   native binary must work. The known exceptions (Next.js and Netlify's esbuild bundler without
//   the config of the docs) must still build and load
//
// The tools are pinned below and installed with Bun (the fastest; `--pm npm` or `--pm pnpm` for
// another one, npm when Bun is not there). The checks run in parallel: the bundlers, then the
// deployment builds, then every deployment with the binaries hidden at once.
//
//   bun run build && bun run test:bundlers
//   node scripts/bundler_check.mjs --tarball lipilekhika-1.1.0.tgz   (a tarball packed before)
//   node scripts/bundler_check.mjs --only esbuild,next                 (some of the checks)
//   node scripts/bundler_check.mjs --pm npm                            (install with npm)
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const only = arg('--only')?.split(',');
/** builds at the same time (each one is a process, Next.js builds use several cores) */
const CONCURRENCY = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));

const TEXT = 'namaskAra';
const EXPECTED = 'नमस्कार';
const MISSING = 'Missing native Lipilekhika binary';

/** What every consumer reports (the module is `m`), as JSON */
const REPORT_BODY = `
  const out = { native: await m.isNativeAvailable() };
  try {
    out.result = await m.transliterate_node(${JSON.stringify(TEXT)}, 'Normal', 'Devanagari');
  } catch (error) {
    out.error = String(error && error.message);
  }
  return out;`;
const asResponse = (body) => body.replace('return out;', 'return Response.json(out);');

const ESM_ENTRY = `import * as m from 'lipilekhika/node';
async function report() {${REPORT_BODY}
}
report().then((out) => console.log('REPORT ' + JSON.stringify(out)));
`;
const CJS_ENTRY = `const m = require('lipilekhika/node');
async function report() {${REPORT_BODY}
}
report().then((out) => console.log('REPORT ' + JSON.stringify(out)));
`;

const NEXT_ROUTE = `import * as m from 'lipilekhika/node';
export const dynamic = 'force-dynamic';
export async function GET() {${asResponse(REPORT_BODY)}
}
`;
const NITRO_ROUTE = `import * as m from 'lipilekhika/node';
export default defineEventHandler(async () => {${REPORT_BODY}
});
`;
const SVELTEKIT_ROUTE = `import * as m from 'lipilekhika/node';
export async function GET() {${asResponse(REPORT_BODY)}
}
`;
const SVELTEKIT_CONFIG = (adapter) => `import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '@sveltejs/adapter-${adapter}';
export default {
  plugins: [sveltekit({ adapter: adapter(${adapter === 'vercel' ? "{ runtime: 'nodejs22.x' }" : ''}) })]
};
`;
const SVELTEKIT_HTML =
  '<!doctype html><html><head>%sveltekit.head%</head><body><div>%sveltekit.body%</div></body></html>\n';

// Netlify Functions: `export default` (v2) and `exports.handler` (v1)
const NETLIFY_V2 = `import * as m from 'lipilekhika/node';
export default async () => {${asResponse(REPORT_BODY)}
};
`;
const NETLIFY_V1 = `const m = require('lipilekhika/node');
exports.handler = async () => {${REPORT_BODY.replace(
  'return out;',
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
/** Runs a Vercel function (Build Output API, `.vc-config.json`) as its launcher does: `fetch` */
const VERCEL_RUN = `import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [funcDir, route] = process.argv.slice(2);
const config = JSON.parse(readFileSync(path.join(funcDir, '.vc-config.json'), 'utf8'));
process.chdir(funcDir);
const mod = await import(pathToFileURL(path.join(funcDir, config.handler)).href);
const res = await mod.default.fetch(new Request('http://localhost' + route));
console.log('REPORT ' + (await res.text()));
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
const WEBPACK_CONFIG = `module.exports = (env) => ({
  mode: 'production',
  target: 'node',
  entry: env.entry,
  output: { path: env.out, filename: 'main.js', library: { type: 'commonjs2' } },
  optimization: { minimize: false }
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

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(String(port)));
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

/** Runs a built file, returns its report */
const runReport = async (file, env = {}) =>
  parseReport(await exec(process.execPath, [file], path.dirname(file), env, 60_000));

/** Starts a built server, fetches its route, returns its report */
async function serverReport(server, cwd, route, env = {}) {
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
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}${route}`);
        const body = await res.text();
        try {
          return JSON.parse(body);
        } catch {
          return { loadError: `HTTP ${res.status}: ${tail(body, 10)}\n${tail(output)}` };
        }
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    return { loadError: `server did not answer\n${tail(output)}` };
  } finally {
    child.kill();
  }
}

// --- results ---

let failed = 0;
const pass = (label, note) => ({ label, ok: true, note });
const failure = (label, detail) => ({ label, ok: false, detail });
function print(results) {
  for (const r of results.filter(Boolean)) {
    if (r.ok) console.log(`  ok  ${r.label}${r.note ? ` (${r.note})` : ''}`);
    else {
      failed++;
      console.log(`  FAIL ${r.label}\n${indent(r.detail)}`);
    }
  }
}

/** The report of a working native binding, or why not */
const nativeProblem = (r) =>
  r.loadError
    ? `failed to load:\n${r.loadError}`
    : r.native !== true || r.result !== EXPECTED
      ? `native: ${JSON.stringify(r)}`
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

/**
 * A bundle that has the package in it: loads; native or "Missing native binary" out of the box;
 * native with the path env var; the JS engine with the fallback
 */
async function checkBundle(label, file, binaryPath) {
  const plain = await runReport(file);
  if (plain.loadError) return failure(label, `failed to load:\n${plain.loadError}`);
  let note;
  if (plain.native === true && plain.result === EXPECTED) note = 'native out of the box';
  else if (plain.native === false && plain.error?.includes(MISSING))
    note = 'no binary found, as expected';
  else return failure(label, `out of the box: ${JSON.stringify(plain)}`);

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
  return pass(label, note);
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

/** `{ label, build: () => Promise<file | { error }> }` per bundle */
function bundlerChecks(app, hasBun) {
  const esm = path.join(app, 'entry.mjs');
  const cjs = path.join(app, 'entry.cjs');
  const out = (name) => path.join(app, 'out', name);
  const build = async (command, args, outDir, name = 'entry', env = {}) => {
    const res = await exec(command, args, app, env);
    if (!res.ok) return { error: tail(res.output) };
    try {
      return builtFile(outDir, name);
    } catch (error) {
      return { error: error.message };
    }
  };
  const checks = [];
  for (const [format, entry, ext] of [
    ['esm', esm, 'mjs'],
    ['cjs', esm, 'cjs'],
    ['cjs', cjs, 'cjs'],
    // the CommonJS build in ES module output: no `__dirname` there (it threw as it was loaded)
    ['esm', cjs, 'mjs']
  ]) {
    const from = entry === esm ? 'import' : 'require';
    const id = `${from}-${format}`;
    checks.push({
      label: `esbuild ${from} -> ${format}`,
      build: () =>
        build(
          bin(app, 'esbuild'),
          [
            entry,
            '--bundle',
            '--platform=node',
            `--format=${format}`,
            ...(format === 'esm' ? ['--splitting'] : []),
            // what esbuild users add so that `require` works in ES module output
            ...(format === 'esm' && entry === cjs
              ? [
                  "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
                ]
              : []),
            `--outdir=${out(`esbuild-${id}`)}`,
            `--out-extension:.js=.${ext}`
          ],
          out(`esbuild-${id}`)
        )
    });
    checks.push({
      label: `rollup ${from} -> ${format}`,
      build: () =>
        build(
          bin(app, 'rollup'),
          [
            '-c',
            'rollup.config.mjs',
            '--environment',
            `INPUT:${entry},FORMAT:${format},EXT:${ext}`
          ],
          out(`rollup-${format}-${path.basename(entry)}`)
        )
    });
    checks.push({
      label: `rolldown ${from} -> ${format}`,
      build: () =>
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
          out(`rolldown-${id}`)
        )
    });
    checks.push({
      label: `vite ssr (bundled) ${from} -> ${format}`,
      build: () =>
        build(
          bin(app, 'vite'),
          ['build', '--config', 'vite.config.mjs', '--logLevel', 'error'],
          out(`vite-${id}`),
          'entry',
          { VITE_INPUT: entry, VITE_FORMAT: format, VITE_OUT: out(`vite-${id}`), VITE_EXT: ext }
        )
    });
    if (format === 'cjs') {
      checks.push({
        label: `webpack ${from} -> cjs`,
        build: () =>
          build(
            bin(app, 'webpack'),
            [
              '--config',
              'webpack.config.cjs',
              '--env',
              `entry=${entry}`,
              '--env',
              `out=${out(`webpack-${id}`)}`
            ],
            out(`webpack-${id}`),
            'main'
          )
      });
    }
    if (hasBun) {
      checks.push({
        label: `bun build ${from} -> ${format}`,
        build: () =>
          build(
            'bun',
            [
              'build',
              entry,
              '--target=node',
              `--format=${format}`,
              `--outdir=${out(`bun-${id}`)}`,
              `--entry-naming=[name].${ext}`,
              ...(format === 'esm' ? ['--splitting'] : [])
            ],
            out(`bun-${id}`)
          )
      });
    }
  }
  return checks;
}

/**
 * The deployments, `{ label, build: () => Promise<step> }`. A step is a result (failed build, or a
 * check run in place), or `{ run: () => Promise<result> }`: a deployed copy, run once the project's
 * binaries are hidden. Each `lane` is built in order (they share a project), the lanes in parallel
 */
function deploymentLanes(app, tmp) {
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
  // also in a monorepo (`node_modules` above the Next.js project)
  const nextConfig = (nodeModules) =>
    `serverExternalPackages: ['lipilekhika'], outputFileTracingIncludes: { '/**': ['${nodeModules}/lipilekhika/dist/native/**'] }`;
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
      build: async () => {
        // single package: the Next.js project is the temp project (its node_modules); monorepo: a
        // directory below it
        const nextApp = nested ? path.join(app, 'next-app') : app;
        mkdirSync(path.join(nextApp, 'app', 'api', 't'), { recursive: true });
        if (nested) writeFileSync(path.join(nextApp, 'package.json'), '{ "private": true }\n');
        const root = JSON.stringify(app);
        const extra = config
          ? `, ${nextConfig(nested ? '../node_modules' : './node_modules')}`
          : '';
        writeFileSync(
          path.join(nextApp, 'next.config.mjs'),
          `export default { output: 'standalone', outputFileTracingRoot: ${root}, turbopack: { root: ${root} }${extra} };\n`
        );
        writeFileSync(path.join(nextApp, 'app', 'api', 't', 'route.js'), NEXT_ROUTE);
        try {
          // the build itself must always succeed (it failed on `new URL('../native/', ...)`)
          const res = await exec(bin(app, 'next'), args, nextApp, { NEXT_TELEMETRY_DISABLED: '1' });
          if (!res.ok) return failure(label, `build failed:\n${tail(res.output)}`);
          const deployed = path.join(tmp, `deploy-${idOf(label)}`);
          cpSync(path.join(nextApp, '.next', 'standalone'), deployed, COPY);
          const server = path.join(deployed, nested ? 'next-app' : '', 'server.js');
          return {
            run: async () =>
              deploymentResult(
                label,
                await serverReport(server, path.dirname(server), '/api/t', {
                  NEXT_TELEMETRY_DISABLED: '1'
                }),
                required,
                'builds; binary not traced without the config of the docs, known'
              )
          };
        } finally {
          // the next build starts from a project without this one's files
          for (const file of ['next.config.mjs', 'app', '.next']) {
            rmSync(path.join(nextApp, file), { recursive: true, force: true });
          }
        }
      }
    }))
  );

  // SvelteKit (`lipilekhika` in the app's `dependencies`, as a user has it). adapter-vercel traces
  // the function's files with nft (the setup that broke): run as Vercel's launcher does, from a copy.
  // adapter-node keeps dependencies external: run where `node_modules` is installed
  for (const adapter of ['vercel', 'node']) {
    const label = `sveltekit (adapter-${adapter})`;
    lanes.push([
      {
        label,
        build: async () => {
          const skApp = path.join(app, `sveltekit-${adapter}`);
          mkdirSync(path.join(skApp, 'src', 'routes', 'api', 't'), { recursive: true });
          writeFileSync(
            path.join(skApp, 'package.json'),
            '{ "private": true, "type": "module", "dependencies": { "lipilekhika": "*" } }\n'
          );
          writeFileSync(path.join(skApp, 'vite.config.js'), SVELTEKIT_CONFIG(adapter));
          writeFileSync(path.join(skApp, 'src', 'app.html'), SVELTEKIT_HTML);
          writeFileSync(
            path.join(skApp, 'src', 'routes', 'api', 't', '+server.js'),
            SVELTEKIT_ROUTE
          );
          const res = await exec(bin(app, 'vite'), ['build'], skApp);
          if (!res.ok) return failure(label, `build failed:\n${tail(res.output)}`);
          if (adapter === 'node') {
            const server = path.join(skApp, 'build', 'index.js');
            return deploymentResult(label, await serverReport(server, skApp, '/api/t'), true);
          }
          const functions = path.join(skApp, '.vercel', 'output', 'functions');
          const func = findVercelFunction(functions);
          if (!func) return failure(label, `no function in ${functions}`);
          const deployed = path.join(tmp, `deploy-${idOf(label)}`);
          cpSync(func, deployed, COPY);
          return {
            run: async () =>
              deploymentResult(
                label,
                parseReport(
                  await exec(
                    process.execPath,
                    [path.join(app, 'vercel_run.mjs'), deployed, '/api/t'],
                    deployed
                  )
                ),
                true
              )
          };
        }
      }
    ]);
  }

  // Netlify Functions, packaged by Netlify's bundler (zip-it-and-ship-it) as a directory, copied
  // out of the project. `export default` functions are always traced (nft), `handler` ones with the
  // configured `node_bundler`: esbuild bundles the package, so it needs `external_node_modules`
  for (const [label, file, source, config, required] of [
    ['netlify function (export default)', 'fn.mjs', NETLIFY_V2, {}, true],
    ['netlify function (handler)', 'fn.js', NETLIFY_V1, {}, true],
    [
      'netlify function (handler, esbuild + external_node_modules)',
      'fn.js',
      NETLIFY_V1,
      { nodeBundler: 'esbuild', externalNodeModules: ['lipilekhika'] },
      true
    ],
    ['netlify function (handler, esbuild)', 'fn.js', NETLIFY_V1, { nodeBundler: 'esbuild' }, false]
  ]) {
    lanes.push([
      {
        label,
        build: async () => {
          const id = idOf(label);
          const functions = path.join(app, `netlify-${id}`, 'functions');
          mkdirSync(functions, { recursive: true });
          writeFileSync(path.join(functions, file), source);
          const out = path.join(app, 'out', id);
          mkdirSync(out, { recursive: true });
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
          return {
            run: async () =>
              deploymentResult(
                label,
                parseReport(
                  await exec(
                    process.execPath,
                    [path.join(app, 'netlify_run.mjs'), entry, String(result.runtimeAPIVersion)],
                    fnDir
                  )
                ),
                required,
                'loads; binary not packaged without external_node_modules, known',
                `bundler ${result.bundler}`
              )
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
        mkdirSync(path.join(nitroApp, 'routes'), { recursive: true });
        writeFileSync(path.join(nitroApp, 'nitro.config.mjs'), 'export default {};\n');
        writeFileSync(path.join(nitroApp, 'routes', 't.js'), NITRO_ROUTE);
        const res = await exec(bin(app, 'nitropack'), ['build'], nitroApp, {
          NITRO_PRESET: 'node-server'
        });
        if (!res.ok) return failure(label, `build failed:\n${tail(res.output)}`);
        const deployed = path.join(tmp, 'deploy-nitro');
        cpSync(path.join(nitroApp, '.output'), deployed, COPY);
        const server = path.join(deployed, 'server', 'index.mjs');
        return {
          run: async () => deploymentResult(label, await serverReport(server, deployed, '/t'), true)
        };
      }
    }
  ]);
  return lanes;
}

/** Installs the tarball and the tools into `app` with Bun, pnpm or npm */
function install(pm, app, tarball) {
  const specs = Object.entries(TOOLS).map(([name, version]) => `${name}@${version}`);
  if (pm === 'bun') return runOrThrow('bun', ['add', '--no-summary', tarball, ...specs], app);
  if (pm === 'pnpm') {
    // the npm (hoisted) layout, like the other two: the tools resolve their own dependencies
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
  const started = Date.now();
  install(pm, app, tarball);
  console.log(`Installed with ${pm} in ${((Date.now() - started) / 1000).toFixed(1)} s`);

  const nativeDir = path.join(app, 'node_modules', 'lipilekhika', 'dist', 'native');
  const binaries = existsSync(nativeDir) ? readdirSync(nativeDir) : [];
  // the binary this platform loads (for the env var check)
  const binaryPath = binaries
    .map((f) => path.join(nativeDir, f))
    .find((f) => {
      try {
        process.dlopen({ exports: {} }, f);
        return true;
      } catch {
        return false;
      }
    });
  if (!binaryPath) throw new Error(`no native binary for this platform in ${nativeDir}`);

  for (const [file, content] of [
    ['entry.mjs', ESM_ENTRY],
    ['entry.cjs', CJS_ENTRY],
    ['rollup.config.mjs', ROLLUP_CONFIG],
    ['vite.config.mjs', VITE_CONFIG],
    ['webpack.config.cjs', WEBPACK_CONFIG],
    ['netlify_zip.mjs', NETLIFY_ZIP],
    ['netlify_run.mjs', NETLIFY_RUN],
    ['vercel_run.mjs', VERCEL_RUN]
  ]) {
    writeFileSync(path.join(app, file), content);
  }

  console.log(`Bundlers (the package in the output; ${CONCURRENCY} at a time)`);
  const bundlers = bundlerChecks(app, hasBun).filter((c) => selected(c.label));
  print(
    await pool(
      bundlers.map(({ label, build }) => async () => {
        const file = await build();
        if (typeof file !== 'string') return failure(label, `build failed:\n${file.error}`);
        return checkBundle(label, file, binaryPath);
      }),
      CONCURRENCY
    )
  );

  console.log('Deployments (the native binary must work)');
  // builds (and the checks run in place), lanes in parallel
  const lanes = deploymentLanes(app, tmp)
    .map((lane) => lane.filter((c) => selected(c.label)))
    .filter((lane) => lane.length > 0);
  const steps = (
    await pool(
      lanes.map((lane) => async () => {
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
      CONCURRENCY
    )
  ).flat();
  // the deployed copies, all at once with the project's binaries hidden: a build can have the
  // project's absolute path in it (webpack writes the path of `import.meta.url`), which would find
  // them here and pass where a real deployment fails
  const deployedRuns = steps.filter((s) => s.step.run);
  if (deployedRuns.length > 0) renameSync(nativeDir, `${nativeDir}.hidden`);
  try {
    const ran = await Promise.all(deployedRuns.map((s) => s.step.run()));
    deployedRuns.forEach((s, i) => (s.step = ran[i]));
  } finally {
    if (deployedRuns.length > 0) renameSync(`${nativeDir}.hidden`, nativeDir);
  }
  print(steps.map((s) => s.step));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`bundler check failed (${failed})`);
  process.exit(1);
}
console.log('bundler check passed');
