// Compares the WebAssembly builds of the Zig package (`zig build wasm`) and of the Rust crate
// (`packages/js/wasm`, `./gen_wasm.sh`): binary & section sizes (raw/gzip/brotli), startup,
// speed & percentiles over all test_data transliteration cases, and peak linear memory.
// Run from `packages/zig` with Node or Bun:
//
//   node bench/wasm_compare.mjs
//   bun bench/wasm_compare.mjs
//
// Every `.wasm` in zig-out/wasm/ is measured (the Zig builds, plus any `wasm-opt` copies placed there).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadLipi } from '../wasm/lipi.mjs';

// Bun parses YAML natively (CI installs no npm packages for Zig); Node falls back to the `yaml`
// package of the JS workspace.
const YAML = typeof Bun !== 'undefined' && Bun.YAML ? Bun.YAML : (await import('yaml')).default;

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

// ---- WASM section parser (code = 10, data = 11) ----

function readUleb128(buf, pos) {
  let result = 0;
  let shift = 0;
  while (true) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return [result, pos];
}

function wasmSections(buf) {
  let pos = 8; // skip magic + version
  let code = Buffer.alloc(0);
  let data = Buffer.alloc(0);
  while (pos < buf.length) {
    const id = buf[pos++];
    let size;
    [size, pos] = readUleb128(buf, pos);
    const payload = buf.subarray(pos, pos + size);
    if (id === 10) code = payload;
    else if (id === 11) data = payload;
    pos += size;
  }
  return { code, data };
}

function compressSizes(buf) {
  return {
    raw: buf.length,
    gzip: zlib.gzipSync(buf, { level: 9 }).length,
    brotli: zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
  };
}

// ---- the builds ----

const builds = [];
if (fs.existsSync(path.join(rustPkg, 'lipilekhika_wasm_bg.wasm'))) {
  builds.push({
    name: 'Rust (wasm-bindgen, -O3)',
    wasm: path.join(rustPkg, 'lipilekhika_wasm_bg.wasm'),
    glue: path.join(rustPkg, 'lipilekhika_wasm.js'),
    async load(module) {
      // a fresh copy of the glue module for each load (it keeps the instance in a global)
      const glue = await import(`${path.join(rustPkg, 'lipilekhika_wasm.js')}?${Math.random()}`);
      const exports = glue.initSync({ module });
      const memory = exports.memory;
      const hasFastScratch = typeof glue.wasm_transliterate_buf === 'function';
      if (!hasFastScratch) {
        return {
          transliterate: (text, from, to, options) =>
            options ? glue.transliterate_with_options(text, from, to, options) : glue.transliterate_no_options(text, from, to),
          preload: () => glue.transliterate_no_options('', 1, 11),
          memory: () => memory.buffer.byteLength,
        };
      }
      // Mirrors packages/js/wasm/core.ts fast scratch-buffer path (#249)
      const MAX_SCRATCH_BYTES = 64 * 1024;
      const encoder = new TextEncoder();
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
      const outPtrU32Index = glue.wasm_out_ptr_addr() >>> 2;
      let cachedU8 = null;
      let cachedU32 = null;
      let cachedInView = null;
      let scratchInPtr = 0;
      let scratchInCap = 0;
      function getMemU8() {
        const buf = memory.buffer;
        if (cachedU8 === null || cachedU8.buffer !== buf) {
          cachedU8 = new Uint8Array(buf);
          cachedU32 = new Uint32Array(buf);
          cachedInView = scratchInCap > 0 ? cachedU8.subarray(scratchInPtr, scratchInPtr + scratchInCap) : null;
        }
        return cachedU8;
      }
      function transliterate(text, from, to, options) {
        if (options != null) return glue.transliterate_with_options(text, from, to, options);
        const len = text.length;
        if (len === 0) return '';
        const maxBytes = len * 3;
        if (maxBytes > MAX_SCRATCH_BYTES) return glue.transliterate_no_options(text, from, to);
        if (maxBytes > scratchInCap) {
          const nextCap = Math.min(MAX_SCRATCH_BYTES, Math.max(4096, maxBytes));
          scratchInPtr = glue.wasm_in_buf(nextCap) >>> 0;
          scratchInCap = nextCap;
          cachedInView = getMemU8().subarray(scratchInPtr, scratchInPtr + scratchInCap);
        } else if (cachedU8 === null || cachedU8.buffer !== memory.buffer) {
          getMemU8();
        }
        const written = encoder.encodeInto(text, cachedInView).written;
        const outLen = glue.wasm_transliterate_buf(written, from, to) >>> 0;
        if (outLen === 0xffffffff) return glue.transliterate_no_options(text, from, to);
        if (outLen === 0) return '';
        const outMem = getMemU8();
        const outPtr = cachedU32[outPtrU32Index] >>> 0;
        return decoder.decode(outMem.subarray(outPtr, outPtr + outLen));
      }
      return {
        transliterate,
        preload: () => transliterate('', 1, 11),
        memory: () => memory.buffer.byteLength,
      };
    },
  });
} else {
  console.warn(`no Rust build in ${rustPkg} (run ./gen_wasm.sh in packages/js/wasm)`);
}

const zigOut = path.join(zigDir, 'zig-out/wasm');
const zigGlue = path.join(zigDir, 'wasm/lipi.mjs');
for (const f of fs.existsSync(zigOut) ? fs.readdirSync(zigOut).filter((f) => f.endsWith('.wasm')).sort() : []) {
  builds.push({
    name: `Zig ${f}`,
    wasm: path.join(zigOut, f),
    glue: zigGlue,
    async load(module) {
      const lipi = await loadLipi(module, optionKeys);
      return { transliterate: lipi.transliterate, preload: lipi.preload, memory: () => lipi.memory.buffer.byteLength };
    },
  });
}

// ---- measuring ----

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const percentile = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  const idx = p * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return s[lo] * (1 - (idx - lo)) + s[hi] * (idx - lo);
};
const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
function pass(impl) {
  for (const c of cases) impl.transliterate(c.input, c.from, c.to, c.options);
}

console.log(`${runtime}, ${cases.length} cases (${kb(inputBytes)} of input)\n`);
const results = [];
for (const build of builds) {
  const bytes = fs.readFileSync(build.wasm);
  const sec = wasmSections(bytes);
  // startup, median of 5 fresh loads: compile, instantiate (+ glue), first call (validates lipi_data.bin)
  const compile = [];
  const instantiate = [];
  const first = [];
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

  let wrong = 0;
  const outputs = cases.map((c) => {
    const out = impl.transliterate(c.input, c.from, c.to, c.options);
    if (out !== c.output) wrong++;
    return out;
  });

  for (let i = 0; i < 5; i++) pass(impl); // warm-up (JIT tiers)
  const times = [];
  for (let i = 0; i < 25; i++) {
    const t = performance.now();
    pass(impl);
    times.push(performance.now() - t);
  }
  results.push({
    build,
    size: compressSizes(bytes),
    code: compressSizes(sec.code),
    data: compressSizes(sec.data),
    glue: build.glue ? compressSizes(fs.readFileSync(build.glue)) : null,
    compile: percentile(compile, 0.5),
    instantiate: percentile(instantiate, 0.5),
    first: percentile(first, 0.5),
    wrong,
    outputs,
    avg: avg(times),
    median: percentile(times, 0.5),
    min: Math.min(...times),
    p75: percentile(times, 0.75),
    p99: percentile(times, 0.99),
    memory: impl.memory(),
  });
}

function printTable(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) console.log(r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  '));
}

console.log('=== Size ===');
const sizeRows = [['build', '.wasm', 'gzip', 'brotli', 'code (gz)', 'data (gz)', 'JS glue (br)']];
for (const r of results) {
  sizeRows.push([
    r.build.name,
    kb(r.size.raw),
    kb(r.size.gzip),
    kb(r.size.brotli),
    `${kb(r.code.raw)} (${kb(r.code.gzip)})`,
    `${kb(r.data.raw)} (${kb(r.data.gzip)})`,
    r.glue ? `${kb(r.glue.raw)} (${kb(r.glue.brotli)})` : '-',
  ]);
}
printTable(sizeRows);

console.log('\n=== Startup & Throughput ===');
const perfRows = [['build', 'compile', 'inst', '1st call', 'avg', 'median', 'min', 'p75', 'p99', 'MB/s', 'mem', 'wrong']];
for (const r of results) {
  perfRows.push([
    r.build.name,
    `${r.compile.toFixed(2)} ms`,
    `${r.instantiate.toFixed(2)} ms`,
    `${r.first.toFixed(2)} ms`,
    `${r.avg.toFixed(2)} ms`,
    `${r.median.toFixed(2)} ms`,
    `${r.min.toFixed(2)} ms`,
    `${r.p75.toFixed(2)} ms`,
    `${r.p99.toFixed(2)} ms`,
    (inputBytes / 1024 / 1024 / (r.avg / 1000)).toFixed(1),
    kb(r.memory),
    String(r.wrong),
  ]);
}
printTable(perfRows);

for (const r of results.slice(1)) {
  const diff = r.outputs.filter((o, i) => o !== results[0].outputs[i]).length;
  console.log(`\n${r.build.name} vs ${results[0].build.name}: ${diff} of ${cases.length} outputs differ`);
}
