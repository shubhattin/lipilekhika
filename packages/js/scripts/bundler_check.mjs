// Checks `lipilekhika/node` the way it is used through bundlers and server frameworks: packs the
// package (or takes a packed tarball), installs it in a temp project with each tool, builds a
// consumer (`import` and `require`) and runs what was built.
//
// - bundlers that put the package into the output (esbuild, Rollup, Rolldown, webpack, Vite SSR,
//   Bun; ESM and CommonJS output): the build succeeds and the output loads without throwing. Out of
//   the box it either uses the native binary or fails with "Missing native Lipilekhika binary"
//   (it can not find `dist/native` next to the bundle: printed, not a failure); with
//   `LIPILEKHIKA_NATIVE_LIBRARY_PATH` it uses the native binary, with `LIPILEKHIKA_NATIVE_FALLBACK=js`
//   and no binary the JS engine
// - Vite SSR with the package external and the frameworks that deploy a traced server (Next.js
//   standalone with Turbopack and webpack, Nitro, Netlify Functions): the native binary must work
//   out of the box, from a copy of the deployment output made outside the project (as a deployment
//   has it). The known exceptions (Next.js with Turbopack and Netlify's esbuild bundler without the
//   config of the docs) must still build and load
//
//   bun run build && bun run test:bundlers
//   node scripts/bundler_check.mjs --tarball lipilekhika-1.1.0.tgz   (a tarball packed before)
//   node scripts/bundler_check.mjs --only esbuild,next                 (some of the checks)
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
  '@netlify/zip-it-and-ship-it': '16.7.0'
};

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const only = arg('--only')?.split(',');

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
export async function GET() {${REPORT_BODY.replace('return out;', 'return Response.json(out);')}
}
`;
const NITRO_ROUTE = `import * as m from 'lipilekhika/node';
export default defineEventHandler(async () => {${REPORT_BODY}
});
`;

// Netlify Functions: `export default` (v2) and `exports.handler` (v1)
const NETLIFY_V2 = `import * as m from 'lipilekhika/node';
export default async () => {${REPORT_BODY.replace('return out;', 'return Response.json(out);')}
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

function run(command, args, cwd, env = {}) {
  const res = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: IS_WINDOWS,
    env: { ...process.env, ...env },
    timeout: 10 * 60_000
  });
  return { ok: res.status === 0, output: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() };
}

function runOrThrow(command, args, cwd) {
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', shell: IS_WINDOWS });
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${res.status})`);
}

const bin = (app, name) =>
  path.join(app, 'node_modules', '.bin', IS_WINDOWS ? `${name}.cmd` : name);
const indent = (text) => text.replace(/^/gm, '        ');
const tail = (text, lines = 25) => text.split('\n').slice(-lines).join('\n');

/** Runs a built file, returns its report */
function runReport(file, env) {
  const res = run(process.execPath, [file], path.dirname(file), env);
  const line = res.output.split('\n').find((l) => l.startsWith('REPORT '));
  if (!res.ok || !line) return { loadError: tail(res.output) || `exit code not 0` };
  return JSON.parse(line.slice('REPORT '.length));
}

/** Starts a built server, fetches its route, returns its report */
async function serverReport(command, args, cwd, route, env = {}) {
  const port = String(4100 + Math.floor(Math.random() * 800));
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env, PORT: port, NITRO_PORT: port, HOSTNAME: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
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

let failed = 0;
const ok = (label, note = '') => console.log(`  ok  ${label}${note ? ` (${note})` : ''}`);
const fail = (label, detail) => {
  failed++;
  console.log(`  FAIL ${label}\n${indent(detail)}`);
};

/** The report of a working native binding, or why not */
const nativeProblem = (r) =>
  r.loadError
    ? `failed to load:\n${r.loadError}`
    : r.native !== true || r.result !== EXPECTED
      ? `native: ${JSON.stringify(r)}`
      : null;

/**
 * A bundle that has the package in it: loads; native or "Missing native binary" out of the box;
 * native with the path env var; the JS engine with the fallback
 */
function checkBundle(label, file, binaryPath) {
  const plain = runReport(file, {});
  if (plain.loadError) return fail(label, `failed to load:\n${plain.loadError}`);
  let note;
  if (plain.native === true && plain.result === EXPECTED) note = 'native out of the box';
  else if (plain.native === false && plain.error?.includes(MISSING))
    note = 'no binary next to the bundle, as expected';
  else return fail(label, `out of the box: ${JSON.stringify(plain)}`);

  const withPath = runReport(file, { LIPILEKHIKA_NATIVE_LIBRARY_PATH: binaryPath });
  const problem = nativeProblem(withPath);
  if (problem) return fail(label, `with LIPILEKHIKA_NATIVE_LIBRARY_PATH: ${problem}`);

  const fallback = runReport(file, {
    LIPILEKHIKA_NATIVE_LIBRARY_PATH: path.join(os.tmpdir(), 'nonexistent', 'lipilekhika.node'),
    LIPILEKHIKA_NATIVE_FALLBACK: 'js'
  });
  if (fallback.loadError || fallback.native !== false || fallback.result !== EXPECTED) {
    return fail(label, `with the JS fallback: ${JSON.stringify(fallback)}`);
  }
  ok(label, note);
}

/** The single `.js` / `.mjs` / `.cjs` entry file a bundler wrote into `dir` */
function builtFile(dir, name) {
  const files = readdirSync(dir);
  const file =
    files.find((f) => /^(.*)\.(c|m)?js$/.exec(f)?.[1] === name) ??
    files.find((f) => f.startsWith(name) && /\.(c|m)?js$/.test(f));
  if (!file) throw new Error(`no ${name}.* in ${dir}: ${readdirSync(dir).join(', ')}`);
  return path.join(dir, file);
}

/** `[label, build(app, out) => built file or { error }]` per bundle */
function bundlerChecks(app) {
  const esm = path.join(app, 'entry.mjs');
  const cjs = path.join(app, 'entry.cjs');
  const build = (command, args, outDir, name = 'entry') => {
    const res = run(command, args, app);
    if (!res.ok) return { error: tail(res.output) };
    return builtFile(outDir, name);
  };
  const out = (name) => path.join(app, 'out', name);
  const checks = [];
  for (const [format, entry, ext] of [
    ['esm', esm, 'mjs'],
    ['cjs', esm, 'cjs'],
    ['cjs', cjs, 'cjs']
  ]) {
    const from = entry === esm ? 'import' : 'require';
    const id = `${from}-${format}`;
    checks.push([
      `esbuild ${from} -> ${format}`,
      () =>
        build(
          bin(app, 'esbuild'),
          [
            entry,
            '--bundle',
            '--platform=node',
            `--format=${format}`,
            ...(format === 'esm' ? ['--splitting'] : []),
            `--outdir=${out(`esbuild-${id}`)}`,
            `--out-extension:.js=.${ext}`
          ],
          out(`esbuild-${id}`)
        )
    ]);
    checks.push([
      `rollup ${from} -> ${format}`,
      () =>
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
    ]);
    checks.push([
      `rolldown ${from} -> ${format}`,
      () =>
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
    ]);
    checks.push([
      `vite ssr (bundled) ${from} -> ${format}`,
      () =>
        build(
          bin(app, 'vite'),
          ['build', '--config', 'vite.config.mjs', '--logLevel', 'error'],
          out(`vite-${id}`)
        ),
      { VITE_INPUT: entry, VITE_FORMAT: format, VITE_OUT: out(`vite-${id}`), VITE_EXT: ext }
    ]);
    if (format === 'cjs') {
      checks.push([
        `webpack ${from} -> cjs`,
        () =>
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
      ]);
    }
    if (hasBun) {
      checks.push([
        `bun build ${from} -> ${format}`,
        () =>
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
      ]);
    }
  }
  return checks;
}

const hasBun = run('bun', ['--version'], process.cwd()).ok;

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
  runOrThrow(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
      tarball,
      ...Object.entries(TOOLS).map(([name, version]) => `${name}@${version}`)
    ],
    app
  );
  const nativeDir = path.join(app, 'node_modules', 'lipilekhika', 'dist', 'native');
  /**
   * Runs a deployment copy with the project's binaries hidden, as on a server that only has the
   * deployment: a build can have the project's absolute path in it (webpack writes the path of
   * `import.meta.url`), which would find them here and pass where a real deployment fails
   */
  const asDeployed = async (fn) => {
    renameSync(nativeDir, `${nativeDir}.hidden`);
    try {
      return await fn();
    } finally {
      renameSync(`${nativeDir}.hidden`, nativeDir);
    }
  };
  const binaries = existsSync(nativeDir) ? readdirSync(nativeDir) : [];
  // the binary this platform loads (any of them does for the env var check: the first that loads)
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

  writeFileSync(path.join(app, 'entry.mjs'), ESM_ENTRY);
  writeFileSync(path.join(app, 'entry.cjs'), CJS_ENTRY);
  writeFileSync(path.join(app, 'rollup.config.mjs'), ROLLUP_CONFIG);
  writeFileSync(path.join(app, 'vite.config.mjs'), VITE_CONFIG);
  writeFileSync(path.join(app, 'webpack.config.cjs'), WEBPACK_CONFIG);
  const selected = (label) => !only || only.some((name) => label.startsWith(name));

  console.log('Bundlers (the package in the output)');
  for (const [label, build, env] of bundlerChecks(app)) {
    if (!selected(label)) continue;
    Object.assign(process.env, env ?? {});
    let file;
    try {
      file = build();
    } catch (error) {
      file = { error: String(error.message) };
    }
    for (const key of Object.keys(env ?? {})) delete process.env[key];
    if (typeof file !== 'string') {
      fail(label, `build failed:\n${file.error}`);
      continue;
    }
    checkBundle(label, file, binaryPath);
  }

  console.log('Deployments (the native binary must work out of the box)');
  // Vite SSR keeps dependencies external by default: the package is loaded from node_modules
  if (selected('vite ssr (external)')) {
    const label = 'vite ssr (external) import -> esm';
    const outDir = path.join(app, 'out', 'vite-external');
    const res = run(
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
    if (!res.ok) fail(label, `build failed:\n${tail(res.output)}`);
    else {
      const problem = nativeProblem(runReport(builtFile(outDir, 'entry'), {}));
      if (problem) fail(label, problem);
      else ok(label);
    }
  }

  // Next.js standalone output, copied out of the project and run with the project's binaries
  // hidden, as deployed. Next.js bundles the package into its server code (webpack writes the build
  // machine's path for `import.meta.url`), so the binary is found in the deployment's `node_modules`
  // (`process.cwd()`). Out of the box that works with webpack in a single-package project; the
  // config of the docs (`serverExternalPackages` + `outputFileTracingIncludes`) must work with
  // webpack and Turbopack, also in a monorepo (`node_modules` above the Next.js project). Turbopack
  // without the config must build, it does not trace the binary (printed, not a failure)
  const NEXT_DOCS_CONFIG = (nodeModules) =>
    `serverExternalPackages: ['lipilekhika'], outputFileTracingIncludes: { '/**': ['${nodeModules}/lipilekhika/dist/native/**'] }`;
  for (const [label, args, nested, config, required] of [
    ['next (webpack) standalone', ['build', '--webpack'], false, false, true],
    ['next (webpack) standalone + docs config', ['build', '--webpack'], false, true, true],
    ['next (turbopack) standalone + docs config', ['build'], false, true, true],
    ['next (webpack) monorepo standalone + docs config', ['build', '--webpack'], true, true, true],
    ['next (turbopack) monorepo standalone + docs config', ['build'], true, true, true],
    ['next (turbopack) standalone', ['build'], false, false, false]
  ]) {
    if (!selected(label)) continue;
    // single package: the Next.js project is the temp project (its node_modules); monorepo: a
    // directory below it
    const nextApp = nested ? path.join(app, 'next-app') : app;
    rmSync(path.join(nextApp, '.next'), { recursive: true, force: true });
    mkdirSync(path.join(nextApp, 'app', 'api', 't'), { recursive: true });
    if (nested) writeFileSync(path.join(nextApp, 'package.json'), '{ "private": true }\n');
    const root = JSON.stringify(app);
    const extra = config
      ? `, ${NEXT_DOCS_CONFIG(nested ? '../node_modules' : './node_modules')}`
      : '';
    writeFileSync(
      path.join(nextApp, 'next.config.mjs'),
      `export default { output: 'standalone', outputFileTracingRoot: ${root}, turbopack: { root: ${root} }${extra} };\n`
    );
    writeFileSync(path.join(nextApp, 'app', 'api', 't', 'route.js'), NEXT_ROUTE);
    // the build itself must always succeed (it failed on `new URL('../native/', ...)`)
    const res = run(bin(app, 'next'), args, nextApp, { NEXT_TELEMETRY_DISABLED: '1' });
    if (!res.ok) {
      fail(label, `build failed:\n${tail(res.output)}`);
      continue;
    }
    const deployed = path.join(tmp, `deploy-${label.replace(/\W+/g, '-')}`);
    cpSync(path.join(nextApp, '.next', 'standalone'), deployed, { recursive: true });
    const server = path.join(deployed, nested ? 'next-app' : '', 'server.js');
    const report = await asDeployed(() =>
      serverReport(process.execPath, [server], path.dirname(server), '/api/t', {
        NEXT_TELEMETRY_DISABLED: '1'
      })
    );
    const problem = nativeProblem(report);
    if (!problem) ok(label);
    else if (required) fail(label, problem);
    else if (report.error?.includes(MISSING)) {
      ok(label, 'builds; binary not traced without the config of the docs, known');
    } else fail(label, problem);
    // the next build starts from a project without this one's files
    for (const file of ['next.config.mjs', 'app', '.next']) {
      rmSync(path.join(nextApp, file), { recursive: true, force: true });
    }
  }

  // Netlify Functions, packaged by Netlify's bundler (zip-it-and-ship-it) as a directory, copied
  // out of the project. `export default` functions are always traced (nft), `handler` ones with the
  // configured `node_bundler`: esbuild bundles the package, so it needs `external_node_modules`
  writeFileSync(path.join(app, 'netlify_zip.mjs'), NETLIFY_ZIP);
  writeFileSync(path.join(app, 'netlify_run.mjs'), NETLIFY_RUN);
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
    if (!selected(label)) continue;
    const id = label.replace(/\W+/g, '-');
    const functions = path.join(app, `netlify-${id}`, 'functions');
    mkdirSync(functions, { recursive: true });
    writeFileSync(path.join(functions, file), source);
    const out = path.join(app, 'out', id);
    mkdirSync(out, { recursive: true });
    const res = run(
      process.execPath,
      ['netlify_zip.mjs', functions, out, app, JSON.stringify(config)],
      app
    );
    const line = res.output.split('\n').find((l) => l.startsWith('RESULT '));
    if (!res.ok || !line) {
      fail(label, `packaging failed:\n${tail(res.output)}`);
      continue;
    }
    const result = JSON.parse(line.slice('RESULT '.length));
    const deployed = path.join(tmp, `deploy-${id}`);
    cpSync(out, deployed, { recursive: true });
    const fnDir = path.join(deployed, path.basename(result.path));
    const entry =
      result.runtimeAPIVersion === 2
        ? path.join(fnDir, path.relative(app, result.mainFile))
        : path.join(fnDir, result.entryFilename);
    const ran = await asDeployed(() =>
      run(
        process.execPath,
        [path.join(app, 'netlify_run.mjs'), entry, String(result.runtimeAPIVersion)],
        fnDir
      )
    );
    const reportLine = ran.output.split('\n').find((l) => l.startsWith('REPORT '));
    const report = reportLine
      ? JSON.parse(reportLine.slice('REPORT '.length))
      : { loadError: tail(ran.output) || 'no report' };
    const problem = nativeProblem(report);
    if (!problem) ok(label, `bundler ${result.bundler}`);
    else if (required) fail(label, problem);
    else if (report.error?.includes(MISSING)) {
      ok(label, 'loads; binary not packaged without external_node_modules, known');
    } else fail(label, problem);
  }

  // Nitro (Nuxt's server, node-server preset): node_modules traced into `.output`
  if (selected('nitro')) {
    const label = 'nitro (node-server) .output';
    const nitroApp = path.join(app, 'nitro-app');
    mkdirSync(path.join(nitroApp, 'routes'), { recursive: true });
    writeFileSync(path.join(nitroApp, 'nitro.config.mjs'), 'export default {};\n');
    writeFileSync(path.join(nitroApp, 'routes', 't.js'), NITRO_ROUTE);
    const res = run(bin(app, 'nitropack'), ['build'], nitroApp, { NITRO_PRESET: 'node-server' });
    if (!res.ok) fail(label, `build failed:\n${tail(res.output)}`);
    else {
      const deployed = path.join(tmp, 'deploy-nitro');
      cpSync(path.join(nitroApp, '.output'), deployed, { recursive: true });
      const server = path.join(deployed, 'server', 'index.mjs');
      const problem = nativeProblem(
        await asDeployed(() => serverReport(process.execPath, [server], deployed, '/t'))
      );
      if (problem) fail(label, problem);
      else ok(label);
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`bundler check failed (${failed})`);
  process.exit(1);
}
console.log('bundler check passed');
