// Compares the WebAssembly builds of the C library (`./build.sh`) and of the Rust crate
// (`packages/js/wasm/gen_wasm.sh`, if it was built), and any other `.wasm` files given (with the same
// exports): checks every case, then the sizes, the start and the speed.
//
//   bun scripts/gen_test_cases.ts build/cases && node wasm/compare.mjs [file.wasm ...]
//
// From `packages/c`, also with `bun`. Every build is called in the same way here, so the times are the
// ones of the modules and not of the JS around them.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.resolve(import.meta.dirname, '..');
const rust = path.resolve(root, '../js/wasm/pkg/lipilekhika_wasm_bg.wasm');
const files = [
  ['C', path.join(root, 'build/wasm/lipilekhika-c.wasm')],
  ['C++', path.join(root, 'build/wasm/lipilekhika-cpp.wasm')],
  ...(fs.existsSync(rust) ? [['Rust', rust]] : []),
  ...process.argv.slice(2).map((file) => [path.basename(file, '.wasm'), file])
];

// ---- the cases ----

const names = fs.readFileSync(path.join(root, 'src/generated/names.h'), 'utf-8');
const ids_header = fs.readFileSync(path.join(root, 'include/lipilekhika_ids.h'), 'utf-8');
const constants = Object.fromEntries(
  [...ids_header.matchAll(/(LIPI_SCRIPT_\w+) = (\d+)/g)].map(([, name, id]) => [name, Number(id)])
);
const script_ids = Object.fromEntries(
  [...names.matchAll(/\{"(.+?)", (LIPI_SCRIPT_\w+),/g)].map(([, name, id]) => [name, constants[id]])
);
const option_keys = [...names.matchAll(/^ {2}"(.+?)",$/gm)].map(([, key]) => key);
const unescape = (text) =>
  text.replace(/\\(.)/g, (_, c) => ({ t: '\t', n: '\n', r: '\r' })[c] ?? c);
const cases = fs
  .readFileSync(path.join(root, 'build/cases/transliteration.tsv'), 'utf-8')
  .trimEnd()
  .split('\n')
  .map((line) => {
    const [at, from, to, options, , input, output] = line.split('\t');
    return {
      at,
      from: script_ids[from],
      to: script_ids[to],
      options: options
        .split(',')
        .filter(Boolean)
        .reduce((mask, key) => mask | (1 << option_keys.indexOf(key)), 0),
      input: unescape(input),
      output: unescape(output)
    };
  });

// ---- the modules ----

/** The Rust build is made with wasm-bindgen: it can import functions, which are never called here */
function instantiate(module) {
  const imports = {};
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    if (kind !== 'function') throw new Error(`imports the ${kind} ${name}`);
    (imports[from] ??= {})[name] = () => {
      throw new Error(`${name} was called`);
    };
  }
  return new WebAssembly.Instance(module, imports).exports;
}

function load(wasm) {
  const MAX_INPUT = 1 << 16;
  const exports = instantiate(wasm);
  const input_at = exports.input_buffer(MAX_INPUT) >>> 1;
  const output_at = exports.output_address() >>> 2;
  let units = new Uint16Array(0);
  let words = new Uint32Array(0);
  let buffer = Buffer.alloc(0);
  const update = () => {
    if (units.length > 0) return;
    units = new Uint16Array(exports.memory.buffer);
    words = new Uint32Array(exports.memory.buffer);
    buffer = Buffer.from(exports.memory.buffer);
  };
  return {
    exports,
    transliterate(text, from, to, options) {
      update();
      buffer.write(text, input_at * 2, 'utf16le');
      const length = exports.transliterate(text.length, from, to, options) >>> 0;
      update();
      const start = (words[output_at] >>> 1) * 2;
      return buffer.toString('utf16le', start, start + length * 2);
    }
  };
}

const ms = (n) => n.toFixed(2).padStart(8);
const kb = (n) => (n / 1024).toFixed(1).padStart(7);

const builds = files.map(([name, file]) => {
  const bytes = fs.readFileSync(file);
  let start = performance.now();
  const wasm = new WebAssembly.Module(bytes);
  const build = load(wasm);
  const instantiated = performance.now() - start;
  start = performance.now();
  build.transliterate('namaste', script_ids.Normal, script_ids.Devanagari, 0);
  const first_call = performance.now() - start;
  let wrong = 0;
  for (const c of cases) {
    const output = build.transliterate(c.input, c.from, c.to, c.options);
    // (the Vedic svaras of Tamil-Extended are not in the outputs of the generated cases)
    if (output === c.output || (c.at.startsWith('auto') && /[\u0951\u0952\u1cda\u1cdb]/.test(output)))
      continue;
    if (wrong++ < 3) console.error(`${name}: ${c.at}: ${output} is not ${c.output}`);
  }
  if (wrong > 0) process.exitCode = 1;
  return { name, bytes, build, instantiated, first_call, wrong, times: [] };
});

// ---- the speed: the builds take turns, so that all of them see the same machine ----

let total = 0;
for (let round = 0; round < 130; round++) {
  for (const { build, times } of builds) {
    const start = performance.now();
    for (const c of cases) total += build.transliterate(c.input, c.from, c.to, c.options).length;
    // (the first ones are compiled by the baseline compiler)
    if (round >= 30) times.push(performance.now() - start);
  }
}
/** Only the module: one long text in, no strings made */
const long = 'dharmakShetre kurukShetre samavetA yuyutsavaH | '.repeat(1000);
for (const b of builds) {
  b.build.transliterate(long, script_ids.Normal, script_ids.Devanagari, 0);
  b.long = Infinity;
}
for (let round = 0; round < 300; round++) {
  for (const b of builds) {
    const start = performance.now();
    b.build.exports.transliterate(long.length, script_ids.Normal, script_ids.Devanagari, 0);
    b.long = Math.min(b.long, performance.now() - start);
    b.build.transliterate(long, script_ids.Normal, script_ids.Devanagari, 0);
  }
}

const runtime = typeof Bun !== 'undefined' ? `Bun ${Bun.version}` : `Node ${process.version}`;
console.log(`${runtime}, ${cases.length} cases, ${total} units written\n`);
console.log(
  'build            raw KB  gzip KB  brotli   start ms  1st call   all: median      min   1 text  memory KB  wrong'
);
for (const b of builds) {
  b.times.sort((x, y) => x - y);
  const row = [
    b.name.padEnd(15),
    kb(b.bytes.length),
    ` ${kb(zlib.gzipSync(b.bytes, { level: 9 }).length)}`,
    kb(zlib.brotliCompressSync(b.bytes).length),
    `  ${ms(b.instantiated)}`,
    ` ${ms(b.first_call)}`,
    `     ${ms(b.times[b.times.length >> 1])}`,
    ms(b.times[0]),
    ms(b.long),
    `  ${(b.build.exports.memory.buffer.byteLength / 1024).toFixed(0).padStart(8)}`,
    String(b.wrong).padStart(6)
  ];
  console.log(row.join(' '));
}
