// Compares the WebAssembly builds of the Zig package (`zig build wasm`) and of the Rust crate
// (`packages/js/wasm`, `./gen_wasm.sh`): size, startup, speed over all test_data transliteration
// cases, memory. Run from `packages/zig` with Node or Bun:
//
//   node bench/wasm_compare.mjs      bun bench/wasm_compare.mjs
//
// Every `.wasm` in zig-out/wasm/ is measured (the builds, and any wasm-opt copies put there).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import YAML from 'yaml';
import { loadLipi } from '../wasm/lipi.mjs';

const zigDir = path.resolve(import.meta.dirname, '..');
const root = path.resolve(zigDir, '../..');
const rustPkg = path.join(root, 'packages/js/wasm/pkg');
const runtime = typeof Bun !== 'undefined' ? `Bun ${Bun.version}` : `Node ${process.version}`;

// ---- the cases ----

function listYaml(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.yaml'))
    .map((e) => path.join(e.parentPath ?? e.path, e.name))
    .sort();
}

const scriptList = JSON.parse(fs.readFileSync(path.join(zigDir, 'data/script_list.json'), 'utf-8'));
const optionKeys = Object.keys(JSON.parse(fs.readFileSync(path.join(zigDir, 'data/custom_options.json'), 'utf-8')));
const scriptId = (name) => {
  const id = scriptList.scripts[name] ?? scriptList.scripts[scriptList.lang_script_map[name]];
  if (id === undefined) throw new Error(`unknown script ${name}`);
  return id;
};

const cases = [];
for (const file of listYaml(path.join(root, 'test_data/transliteration'))) {
  for (const c of YAML.parse(fs.readFileSync(file, 'utf-8')) ?? []) {
    if (c.todo) continue;
    cases.push({ input: c.input, output: c.output, from: scriptId(c.from), to: scriptId(c.to), options: c.options ?? undefined });
  }
}
const inputBytes = cases.reduce((n, c) => n + Buffer.byteLength(c.input), 0);

// ---- the builds ----

const builds = [];
if (fs.existsSync(path.join(rustPkg, 'lipilekhika_wasm_bg.wasm'))) {
  builds.push({
    name: 'Rust (wasm-bindgen, wasm-opt -O)',
    wasm: path.join(rustPkg, 'lipilekhika_wasm_bg.wasm'),
    glue: path.join(rustPkg, 'lipilekhika_wasm.js'),
    async load(module) {
      // a fresh copy of the glue module for each load (it keeps the instance in a global)
      const glue = await import(`${path.join(rustPkg, 'lipilekhika_wasm.js')}?${Math.random()}`);
      const exports = glue.initSync({ module });
      return {
        transliterate: (text, from, to, options) =>
          options ? glue.transliterate_with_options(text, from, to, options) : glue.transliterate_no_options(text, from, to),
        preload: () => glue.transliterate_no_options('', 1, 11),
        memory: () => exports.memory.buffer.byteLength,
      };
    },
  });
} else {
  console.warn(`no Rust build in ${rustPkg} (run ./gen_wasm.sh in packages/js/wasm)`);
}
const zigOut = path.join(zigDir, 'zig-out/wasm');
for (const f of fs.existsSync(zigOut) ? fs.readdirSync(zigOut).filter((f) => f.endsWith('.wasm')).sort() : []) {
  builds.push({
    name: `Zig ${f}`,
    wasm: path.join(zigOut, f),
    async load(module) {
      const lipi = await loadLipi(module, optionKeys);
      return { transliterate: lipi.transliterate, preload: lipi.preload, memory: () => lipi.memory.buffer.byteLength };
    },
  });
}

// ---- measuring ----

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
function sizes(file) {
  const b = fs.readFileSync(file);
  return {
    raw: b.length,
    gzip: zlib.gzipSync(b, { level: 9 }).length,
    brotli: zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
  };
}
function pass(impl) {
  for (const c of cases) impl.transliterate(c.input, c.from, c.to, c.options);
}

console.log(`${runtime}, ${cases.length} cases (${kb(inputBytes)} of input)\n`);
const results = [];
for (const build of builds) {
  const bytes = fs.readFileSync(build.wasm);
  // startup, median of 5 fresh loads: compile, instantiate (+ glue), first call (loads the data)
  const compile = [], instantiate = [], first = [];
  let impl;
  for (let i = 0; i < 5; i++) {
    let t = performance.now();
    const module = new WebAssembly.Module(bytes);
    compile.push(performance.now() - t);
    t = performance.now();
    impl = await build.load(module);
    instantiate.push(performance.now() - t);
    t = performance.now();
    impl.transliterate('namaste', 11, 1);
    first.push(performance.now() - t);
  }

  // correct: every case gives its expected output (the auto Tamil-Extended Vedic cases are
  // skipped in the tests, so a few differ in both)
  let wrong = 0;
  const outputs = cases.map((c) => {
    const out = impl.transliterate(c.input, c.from, c.to, c.options);
    if (out !== c.output) wrong++;
    return out;
  });

  for (let i = 0; i < 3; i++) pass(impl); // warm-up (JIT tiers)
  const times = [];
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    pass(impl);
    times.push(performance.now() - t);
  }
  results.push({ build, size: sizes(build.wasm), glue: build.glue ? sizes(build.glue) : null, compile: median(compile), instantiate: median(instantiate), first: median(first), wrong, outputs, pass: median(times), min: Math.min(...times), memory: impl.memory() });
}

const rows = [['build', '.wasm', 'gzip', 'brotli', 'JS glue', 'compile', 'instantiate', '1st call', 'pass (median)', 'pass (min)', 'MB/s', 'memory', 'wrong']];
for (const r of results) {
  rows.push([
    r.build.name,
    kb(r.size.raw),
    kb(r.size.gzip),
    kb(r.size.brotli),
    r.glue ? `${kb(r.glue.raw)} (${kb(r.glue.brotli)} br)` : '-',
    `${r.compile.toFixed(2)} ms`,
    `${r.instantiate.toFixed(2)} ms`,
    `${r.first.toFixed(2)} ms`,
    `${r.pass.toFixed(2)} ms`,
    `${r.min.toFixed(2)} ms`,
    (inputBytes / 1024 / 1024 / (r.pass / 1000)).toFixed(1),
    r.memory ? kb(r.memory) : '?',
    String(r.wrong),
  ]);
}
const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
for (const r of rows) console.log(r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  '));

// the builds give the same output for every case
for (const r of results.slice(1)) {
  const diff = r.outputs.filter((o, i) => o !== results[0].outputs[i]).length;
  console.log(`\n${r.build.name} vs ${results[0].build.name}: ${diff} of ${cases.length} outputs differ`);
}
