// Checks the WASM entries in the Cloudflare Workers runtime (workerd).
//
// Packs the built package (`bun run build` first, or takes a packed tarball) and installs the
// tarball and the Cloudflare tools in a temp copy of `tests/workerd`, so the export conditions and
// the shipped `.wasm` file are used exactly as in a user's Worker. Each entry runs in its own
// Worker (see `tests/workerd/README.md`), with `wrangler dev`:
// - `wasm`: `lipilekhika/wasm` agrees with the JS output
// - `slim`: `lipilekhika/wasm/slim` asks for `initWasm` first, then agrees with the JS output
// - `root`: `transliterate_wasm` from `lipilekhika` fails, pointing to `lipilekhika/wasm`
// - `node`: `lipilekhika/node` (no native code in Workers) loads, `transliterate_node` throws the
//   missing binary error and with the JS fallback agrees with the JS output; with and without the
//   `nodejs_compat` flag
// Then the production bundle, `wrangler deploy --dry-run` of a Worker that imports only
// `lipilekhika/wasm` (or `slim`): it builds, uploads the `.wasm` file as a module and no base64 copy
// of it, and stays small. And the Cloudflare Vite plugin (`@cloudflare/vite-plugin`, which the docs
// promise works): `vite build` emits the `.wasm` file, the build runs in workerd with
// `vite preview`, and `vite dev` runs the source there too.
//
// The checks run in parallel (each Worker has its own port and config), a few at a time.
//
//   bun run test:workerd
//   node scripts/workerd_check.mjs --tarball lipilekhika-1.1.0.tgz   (a tarball packed before)
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
/** pinned: a new release of a tool must not change the result of an unchanged commit */
const TOOLS = {
  wrangler: '4.160.0',
  // the release made for wrangler 4.160.0 (its own dependency)
  '@cloudflare/vite-plugin': '1.69.1',
  vite: '8.4.1'
};
const IS_WINDOWS = process.platform === 'win32';
/** `wrangler dev` / `vite` servers at the same time (each one runs workerd) */
const CONCURRENCY = Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 2)));
const COMPATIBILITY_DATE = '2026-11-01';
/** the JavaScript of a Worker that imports only `lipilekhika/wasm`, without the `.wasm` file */
const MAX_DEPLOY_JS_BYTES = 64 * 1024;
/** the start of the base64 of a `.wasm` file (`\0asm`): it must not be in a Worker's JavaScript */
const WASM_BASE64_MAGIC = 'AGFzbQ';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};

const WORKERS = {
  wasm: ({ results }) => results.length > 0,
  slim: ({ results, error }, log) => {
    if (!error?.includes('initWasm')) throw new Error(`slim before initWasm: ${error}`);
    log(`slim before initWasm: ${error}`);
    return results.length > 0;
  },
  node: verifyNode,
  'node (nodejs_compat)': verifyNode,
  root: ({ error }, log) => {
    if (!error?.includes("'lipilekhika/wasm'")) {
      throw new Error(`root transliterate_wasm should fail pointing to lipilekhika/wasm: ${error}`);
    }
    log(`root transliterate_wasm fails: ${error}`);
    return true;
  }
};

function verifyNode({ native, error, results }, log) {
  if (native !== false) throw new Error(`node: isNativeAvailable should be false, got ${native}`);
  if (!error?.includes('Missing native Lipilekhika binary')) {
    throw new Error(`node: transliterate_node should throw the missing binary error: ${error}`);
  }
  log(`node: native not available, transliterate_node throws`);
  return results.length > 0;
}

/** The Worker's directory and compatibility flags (`node (nodejs_compat)` runs `node`) */
const workerOptions = (name) =>
  name === 'node (nodejs_compat)'
    ? { dir: 'node', flags: ['nodejs_compat'], id: 'node-compat' }
    : { dir: name, flags: [], id: name };

const writeWranglerConfig = (app, id, main, flags = []) => {
  const file = `wrangler.${id}.jsonc`;
  writeFileSync(
    path.join(app, file),
    JSON.stringify({
      name: `lipilekhika-${id}`,
      main,
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: flags
    })
  );
  return file;
};

function run(command, args, cwd) {
  const res = spawnSync(command, args, { cwd, stdio: 'inherit', shell: IS_WINDOWS });
  if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${res.status})`);
}

/** Runs a command without blocking (the checks run in parallel), resolves with its output */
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

const bin = (app, name) =>
  path.join(app, 'node_modules', '.bin', IS_WINDOWS ? `${name}.cmd` : name);

/** ports given out: the checks run in parallel, a closed port could be handed out again */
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

function stop(child) {
  if (!child?.pid) return;
  try {
    // with a shell (Windows) killing the child would leave wrangler / workerd running
    if (IS_WINDOWS) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    else process.kill(-child.pid);
  } catch {}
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

/**
 * Starts a server (`wrangler dev`, `vite dev`, `vite preview`) of a Worker from `tests/workerd`,
 * waits for `/ping`, checks the JSON of `/` (every WASM result equals the JS one), stops it
 */
async function checkServed(app, label, command, args, verify, log, env = {}) {
  const port = await freePort();
  const server = spawn(command, [...args, '--port', String(port)], {
    cwd: app,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: IS_WINDOWS,
    detached: !IS_WINDOWS
  });
  let output = '';
  server.stdout.on('data', (d) => (output += d));
  server.stderr.on('data', (d) => (output += d));
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 240 && !ready && server.exitCode === null; i++) {
      await new Promise((r) => setTimeout(r, 500));
      ready = await fetch(`${base}/ping`).then(
        (r) => r.ok,
        () => false
      );
    }
    if (!ready) throw new Error(`${label} did not start:\n${output}`);

    const res = await fetch(`${base}/`);
    const body = await res.text();
    if (!res.ok) throw new Error(`${label}: HTTP ${res.status}: ${body}\n${output}`);
    const data = JSON.parse(body);
    for (const { label: name, js, wasm } of data.results) {
      if (js !== wasm) {
        throw new Error(
          `${label} ${name}: wasm ${JSON.stringify(wasm)} != js ${JSON.stringify(js)}`
        );
      }
      log(`${label} ${name} -> ${JSON.stringify(wasm)}`);
    }
    if (!verify(data, (line) => log(`${label}: ${line}`))) throw new Error(`${label}: no results`);
  } finally {
    stop(server);
  }
}

/** `wrangler dev` of one of the Workers */
const devCheck = (name, verify) => async (app, log) => {
  const { dir, flags, id } = workerOptions(name);
  const config = writeWranglerConfig(app, id, `${dir}/index.js`, flags);
  await checkServed(
    app,
    `wrangler dev ${name}`,
    bin(app, 'wrangler'),
    // its own devtools port too: the default one (9229) is taken by the first one started; and its
    // own local state: servers started together on the shared `.wrangler/state` SQLite files fail
    // with `database is locked: SQLITE_BUSY`
    [
      'dev',
      '-c',
      config,
      '--ip',
      '127.0.0.1',
      '--inspector-port',
      String(await freePort()),
      '--persist-to',
      `.wrangler/state-${id}`
    ],
    verify,
    log
  );
};

/**
 * `wrangler deploy --dry-run` of a Worker that imports only one entry: it builds, the `.wasm` file
 * is uploaded as a module (the size of the package's), no base64 copy of it is in the JavaScript,
 * which stays small
 */
const deployCheck = (name) => async (app, log) => {
  const id = `deploy-${name}`;
  const config = writeWranglerConfig(app, id, `deploy/${name}.js`);
  const outDir = path.join(app, 'out', id);
  const res = await exec(
    bin(app, 'wrangler'),
    ['deploy', '--dry-run', '-c', config, '--outdir', outDir],
    app
  );
  if (!res.ok) throw new Error(`wrangler deploy --dry-run ${name} failed:\n${res.output}`);
  const files = readdirSync(outDir);
  const wasmFiles = files.filter((f) => f.endsWith('.wasm'));
  const packageWasm = statSync(path.join(app, 'node_modules/lipilekhika/dist/lipilekhika.wasm'));
  if (
    wasmFiles.length !== 1 ||
    statSync(path.join(outDir, wasmFiles[0])).size !== packageWasm.size
  ) {
    throw new Error(
      `wrangler deploy --dry-run ${name}: expected the package's .wasm file as a module, got ${files.join(', ')}`
    );
  }
  const js = files.filter((f) => /\.(m|c)?js$/.test(f));
  const jsBytes = js.reduce((sum, f) => sum + statSync(path.join(outDir, f)).size, 0);
  if (js.some((f) => readFileSync(path.join(outDir, f), 'utf8').includes(WASM_BASE64_MAGIC))) {
    throw new Error(`wrangler deploy --dry-run ${name}: base64 WASM in the Worker's JavaScript`);
  }
  if (jsBytes > MAX_DEPLOY_JS_BYTES) {
    throw new Error(
      `wrangler deploy --dry-run ${name}: ${jsBytes} bytes of JavaScript (max ${MAX_DEPLOY_JS_BYTES})`
    );
  }
  const upload = res.output.match(/Total Upload: (.*)/)?.[1];
  log(
    `wrangler deploy --dry-run ${name}: .wasm module + ${(jsBytes / 1024).toFixed(1)} KiB JS (upload ${upload})`
  );
};

const VITE_CONFIG = `import { cloudflare } from '@cloudflare/vite-plugin';
const { CF_CONFIG, CF_OUT } = process.env;
export default {
  plugins: [cloudflare({ configPath: CF_CONFIG })],
  build: { outDir: CF_OUT, emptyOutDir: true },
  logLevel: 'warn'
};
`;

/**
 * The Cloudflare Vite plugin: `vite build` of the Worker (the `.wasm` file is an asset, no base64
 * copy in the JavaScript), the build run in workerd with `vite preview`; with `dev`, `vite dev`
 */
const viteCheck = (name, verify, dev) => async (app, log) => {
  const id = `vite-${name}`;
  const config = writeWranglerConfig(app, id, `${name}/index.js`);
  const env = { CF_CONFIG: config, CF_OUT: path.join('out', id) };
  const viteArgs = ['-c', 'vite.cf.config.mjs'];
  if (dev) {
    await checkServed(
      app,
      `vite dev (cloudflare plugin) ${name}`,
      bin(app, 'vite'),
      ['dev', ...viteArgs, '--strictPort', '--host', '127.0.0.1'],
      verify,
      log,
      env
    );
    return;
  }
  const res = await exec(bin(app, 'vite'), ['build', ...viteArgs], app, env);
  if (!res.ok) throw new Error(`vite build (cloudflare plugin) ${name} failed:\n${res.output}`);
  const outDir = path.join(app, env.CF_OUT);
  const files = readdirSync(outDir, { recursive: true }).map(String);
  if (!files.some((f) => f.endsWith('.wasm'))) {
    throw new Error(
      `vite build (cloudflare plugin) ${name}: no .wasm asset in ${files.join(', ')}`
    );
  }
  const base64 = files.filter(
    (f) =>
      /\.(m|c)?js$/.test(f) &&
      readFileSync(path.join(outDir, f), 'utf8').includes(WASM_BASE64_MAGIC)
  );
  if (base64.length > 0) {
    throw new Error(`vite build (cloudflare plugin) ${name}: base64 WASM in ${base64.join(', ')}`);
  }
  log(`vite build (cloudflare plugin) ${name}: .wasm asset emitted, no base64`);
  await checkServed(
    app,
    `vite preview (cloudflare plugin) ${name}`,
    bin(app, 'vite'),
    ['preview', ...viteArgs, '--strictPort', '--host', '127.0.0.1'],
    verify,
    log,
    env
  );
};

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lipilekhika-workerd-'));
let failed = 0;
try {
  let tarball = arg('--tarball');
  if (tarball) {
    tarball = path.resolve(tarball);
  } else {
    run('npm', ['pack', '--pack-destination', tmp], PACKAGE_ROOT);
    tarball = path.join(
      tmp,
      readdirSync(tmp).find((f) => f.endsWith('.tgz'))
    );
  }
  if (!existsSync(tarball)) throw new Error(`no tarball at ${tarball}`);
  const app = path.join(tmp, 'app');
  cpSync(path.join(PACKAGE_ROOT, 'tests/workerd'), app, { recursive: true });
  writeFileSync(path.join(app, 'package.json'), '{ "private": true, "type": "module" }');
  writeFileSync(path.join(app, 'vite.cf.config.mjs'), VITE_CONFIG);
  const started = Date.now();
  run(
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
  console.log(`Installed in ${((Date.now() - started) / 1000).toFixed(1)} s`);

  const checks = [
    ...Object.entries(WORKERS).map(([name, verify]) => [
      `wrangler dev ${name}`,
      devCheck(name, verify)
    ]),
    ['wrangler deploy --dry-run wasm', deployCheck('wasm')],
    ['wrangler deploy --dry-run slim', deployCheck('slim')],
    // one after the other: Vite (8.4) refuses a second `vite preview` / `vite dev` of a project
    [
      'vite (cloudflare plugin)',
      async (app, log) => {
        await viteCheck('wasm', WORKERS.wasm, false)(app, log);
        await viteCheck('slim', WORKERS.slim, false)(app, log);
        await viteCheck('wasm', WORKERS.wasm, true)(app, log);
      }
    ]
  ];
  console.log(`workerd checks (${CONCURRENCY} at a time)`);
  const results = await pool(
    checks.map(([label, check]) => async () => {
      const lines = [];
      const t = Date.now();
      try {
        await check(app, (line) => lines.push(line));
        return { label, ok: true, lines, time: Date.now() - t };
      } catch (error) {
        return { label, ok: false, lines, error, time: Date.now() - t };
      }
    }),
    CONCURRENCY
  );
  for (const r of results) {
    for (const line of r.lines) console.log(`  ok  workerd ${line}`);
    if (!r.ok) {
      failed++;
      console.log(
        `  FAIL workerd ${r.label}\n${String(r.error?.stack ?? r.error).replace(/^/gm, '        ')}`
      );
    } else {
      console.log(`  --  ${r.label} (${(r.time / 1000).toFixed(1)} s)`);
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`workerd check failed (${failed})`);
  process.exit(1);
}
console.log('workerd check passed');
