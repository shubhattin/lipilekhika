#!/usr/bin/env bun

import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** The entries of `lipilekhika/effect*` (in `dist/esm`, and their declarations in `dist`) */
const EFFECT_ENTRIES = [
  'effect',
  'effect_typing',
  'effect_wasm',
  'effect_wasm_slim',
  'effect_node'
];

type RunOptions = {
  cwd: string;
  quiet?: boolean;
};

/**
 * Using a TS Script instead of bash cross platform copatibility
 */
async function main() {
  const thisFile = fileURLToPath(import.meta.url);
  const packageRoot = path.resolve(path.dirname(thisFile), '.');

  await rm(path.join(packageRoot, 'dist'), { recursive: true, force: true });
  runStep('Make Script Data', 'bun', ['run', 'make-script-data'], {
    cwd: path.resolve(packageRoot, '../../lipi_script_data')
  });
  runStep('Build UMD', 'bun', ['cross-env', 'VITE_IS_UMD_BUILD_MODE=true', 'vite', 'build'], {
    cwd: packageRoot
  });
  runStep('Build ESM and CJS', 'bun', ['vite', 'build'], { cwd: packageRoot });

  // Declarations with `tsc` (TypeScript 7 has no compiler API for a Vite plugin), bundled into
  // one self-contained `.d.ts` per entry by api-extractor below. The shared script data package
  // (`@lipilekhika/script-data`) is `.ts` source, its declarations go to `dist/types/script-data`,
  // where `scripts/tsconfig.api-extractor.json` resolves its imports, so they are inlined too.
  const declarationArgs = ['--noEmit', 'false', '--declaration', '--emitDeclarationOnly'];
  runStep(
    'Declarations',
    'bun',
    ['x', 'tsc', '-p', 'tsconfig.json', ...declarationArgs, '--outDir', 'dist/types'],
    { cwd: packageRoot }
  );
  runStep(
    'Declarations (script data)',
    'bun',
    [
      'x',
      'tsc',
      '-p',
      '../../lipi_script_data/tsconfig.json',
      ...declarationArgs,
      '--outDir',
      'dist/types/script-data'
    ],
    { cwd: packageRoot }
  );

  runStep(
    '.d.ts file unification (index)',
    'bun',
    ['api-extractor', 'run', '--local', '--config', 'scripts/api-extractor.json'],
    {
      cwd: packageRoot,
      quiet: true
    }
  );

  runStep(
    '.d.ts file unification (typing)',
    'bun',
    ['api-extractor', 'run', '--local', '--config', 'scripts/api-extractor.typing.json'],
    {
      cwd: packageRoot,
      quiet: true
    }
  );

  runStep(
    '.d.ts file unification (node)',
    'bun',
    ['api-extractor', 'run', '--local', '--config', 'scripts/api-extractor.node.json'],
    {
      cwd: packageRoot,
      quiet: true
    }
  );

  runStep(
    '.d.ts file unification (wasm)',
    'bun',
    ['api-extractor', 'run', '--local', '--config', 'scripts/api-extractor.wasm.json'],
    {
      cwd: packageRoot,
      quiet: true
    }
  );

  runStep(
    '.d.ts file unification (wasm/slim)',
    'bun',
    ['api-extractor', 'run', '--local', '--config', 'scripts/api-extractor.wasm_slim.json'],
    {
      cwd: packageRoot,
      quiet: true
    }
  );

  // `lipilekhika/effect*` import the package by its name, kept as imports of the declarations
  // above: copies of them where `scripts/tsconfig.api-extractor.json` resolves those imports.
  // `lipilekhika/effect` first, the declarations of its sub-entries import it.
  const packageTypes = path.join(packageRoot, 'dist', 'types', 'node_modules', 'lipilekhika');
  await mkdir(packageTypes, { recursive: true });
  for (const name of ['index', 'typing', 'node', 'wasm', 'wasm_slim']) {
    await copyFile(
      path.join(packageRoot, 'dist', `${name}.d.ts`),
      path.join(packageTypes, `${name}.d.ts`)
    );
  }
  for (const name of EFFECT_ENTRIES) {
    runStep(
      `.d.ts file unification (${name})`,
      'bun',
      ['api-extractor', 'run', '--local', '--config', `scripts/api-extractor.${name}.json`],
      { cwd: packageRoot, quiet: true }
    );
    if (name === 'effect') {
      await copyFile(
        path.join(packageRoot, 'dist', 'effect.d.ts'),
        path.join(packageTypes, 'effect.d.ts')
      );
    }
  }

  // The `workerd` / `edge-light` builds of `lipilekhika/wasm` import the `.wasm` file as a module,
  // which only ESM tooling for those runtimes does: no CommonJS build is exported for them.
  // `lipilekhika/effect*` are ESM only, like `effect` (`require` of an ES module loads them in
  // Node.js 20.19+ / 22.12+, Bun and Deno)
  const ESM_ONLY = ['wasm.workerd', 'wasm.edge-light', 'wasm.browser'];
  for (const name of [...ESM_ONLY, ...EFFECT_ENTRIES].map((entry) => `${entry}.cjs`)) {
    await rm(path.join(packageRoot, 'dist', 'cjs', name), { force: true });
  }
  // the chunks only those entries used (eg. of `lipilekhika/effect*`, which import `effect`)
  await removeUnreachableChunks(packageRoot);

  const dist = path.join(packageRoot, 'dist');
  // CommonJS types for the `require` conditions: in this `"type": "module"` package a `.d.ts`
  // describes an ES module, which a CommonJS file can not import (TS1479 with `node16`). The
  // declarations are self-contained (bundled by api-extractor), so the same text as `.d.cts`.
  for (const name of ['index', 'node', 'typing', 'wasm', 'wasm_slim']) {
    await copyFile(path.join(dist, `${name}.d.ts`), path.join(dist, `${name}.d.cts`));
  }
  // types of `lipilekhika/lipilekhika.wasm` (for tooling that imports a `.wasm` file as a module)
  await writeFile(
    path.join(dist, 'lipilekhika.wasm.d.ts'),
    [
      '/**',
      ' * The WASM module of Lipi Lekhika, for `initWasm` from `lipilekhika/wasm/slim`, where the',
      ' * tooling imports a `.wasm` file as a `WebAssembly.Module` (eg. Cloudflare Workers).',
      ' */',
      'declare const wasmModule: WebAssembly.Module;',
      'export default wasmModule;',
      ''
    ].join('\n')
  );

  await rm(path.join(dist, 'types'), { recursive: true, force: true });
  // api-extractor writes it next to the `.d.ts` files, it is not needed in the package
  await rm(path.join(packageRoot, 'tsdoc-metadata.json'), { force: true });
  await rm(path.join(dist, 'tsdoc-metadata.json'), { force: true });
}

await main();

/**
 * Removes the files of the CommonJS build (`dist/cjs`) which no `require` condition of the
 * package's exports loads, directly or through another file (`require("./...")`, the only way
 * rolldown's CommonJS output loads a chunk). Fails if an exported file is missing.
 */
async function removeUnreachableChunks(packageRoot: string) {
  const dir = path.join(packageRoot, 'dist', 'cjs');
  const { exports } = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  const targets = (value: unknown): string[] =>
    typeof value === 'string'
      ? [value]
      : Object.values((value ?? {}) as Record<string, unknown>).flatMap(targets);
  const entries = targets(exports)
    .filter((file) => file.startsWith('./dist/cjs/'))
    .map((file) => path.basename(file));
  const files = new Set((await readdir(dir)).filter((file) => file.endsWith('.cjs')));
  const reachable = new Set<string>();
  const queue = [...new Set(entries)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (reachable.has(file)) continue;
    if (!files.has(file)) throw new Error(`dist/cjs/${file} (exported or required) is missing`);
    reachable.add(file);
    const code = await readFile(path.join(dir, file), 'utf8');
    for (const [, required] of code.matchAll(/require\(["']\.\/([^"']+)["']\)/g)) {
      queue.push(required);
    }
  }
  for (const file of files) {
    if (!reachable.has(file)) await rm(path.join(dir, file));
  }
}

function runStep(name: string, command: string, args: string[], opts: RunOptions) {
  const res = spawnSync(command, args, {
    cwd: opts.cwd,
    stdio: opts.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  });

  if (res.error) {
    throw res.error;
  }

  if (res.status !== 0) {
    if (opts.quiet) {
      const stdout = res.stdout?.toString?.() ?? '';
      const stderr = res.stderr?.toString?.() ?? '';
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    }
    throw new Error(`${name} failed with exit code ${res.status ?? 'unknown'}`);
  }
}
