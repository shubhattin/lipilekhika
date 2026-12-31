// Runs one WASM module of either language on the corpus, in Node.js or Bun:
//   node bench/wasm.mjs MODULE.wasm check|time|load [PASSES] [CASES, from `out/`]
// The strings are copied like in `packages/js/wasm/core.ts`: UTF-16 through a `Buffer` over the memory.
// Prints one line of JSON.
import { readFileSync } from 'node:fs';

const [path, mode, passes = '60', corpus = 'corpus.bin'] = process.argv.slice(2);
const here = new URL('..', import.meta.url).pathname;
const now = () => performance.now();

function read_cases(file) {
  const data = readFileSync(here + 'out/' + file);
  const cases = [];
  let at = 4;
  const text = () => {
    const end = at + 4 + data.readUInt32LE(at);
    const value = data.toString('utf8', at + 4, end);
    at = end;
    return value;
  };
  for (let i = data.readUInt32LE(0); i > 0; i--) {
    const [from, to, flags, options] = [
      data[at],
      data[at + 1],
      data.readUInt16LE(at + 2),
      data.readUInt32LE(at + 4)
    ];
    at += 8;
    const input = text();
    const expected = text();
    if (!(flags & 1))
      cases.push({ from, to, options, input, expected: flags & 8 ? expected : null });
  }
  return cases;
}

const MIN_UNITS = 2048;

/** `packages/js/wasm`: the module has both buffers */
function rust_module({ memory, input_buffer, output_address, transliterate }) {
  let bytes = Buffer.from(memory.buffer);
  let words = new Uint32Array(memory.buffer);
  const output_at = output_address() >>> 2;
  let input = 0;
  let size = 0;
  const update = () => {
    if (words.length !== 0) return;
    bytes = Buffer.from(memory.buffer);
    words = new Uint32Array(memory.buffer);
  };
  return (text, from, to, options) => {
    if (text.length > size) {
      size = Math.max(MIN_UNITS, text.length);
      input = input_buffer(size) >>> 0;
    }
    update();
    bytes.write(text, input, 'utf16le');
    const length = transliterate(text.length, from, to, options) >>> 0;
    update();
    const start = words[output_at] >>> 0;
    return bytes.toString('utf16le', start, start + length * 2);
  };
}

/** `wasm/wasm.blood`: both buffers are of the caller */
function blood_module({
  memory,
  blood_alloc,
  blood_free,
  lipi_new,
  lipi_transliterate,
  lipi_output
}) {
  const state = lipi_new();
  let bytes = Buffer.from(memory.buffer);
  let [input, input_size, output, output_size] = [0, 0, 0, 0];
  const update = () => {
    if (bytes.length === 0) bytes = Buffer.from(memory.buffer);
  };
  const grow_output = (size) => {
    if (output_size > 0) blood_free(output, output_size * 2);
    output_size = size;
    output = blood_alloc(size * 2, 16) >>> 0;
  };
  return (text, from, to, options) => {
    const { length: units } = text;
    if (units > input_size) {
      if (input_size > 0) blood_free(input, input_size * 2);
      input_size = Math.max(MIN_UNITS, units);
      input = blood_alloc(input_size * 2, 16) >>> 0;
      if (output_size < input_size * 2) grow_output(input_size * 2);
    }
    update();
    bytes.write(text, input, 'utf16le');
    const length =
      lipi_transliterate(state, input, units, from, to, options, output, output_size) >>> 0;
    if (length > output_size) {
      grow_output(length);
      lipi_output(state, output, output_size);
    }
    update();
    return bytes.toString('utf16le', output, output + length * 2);
  };
}

const wasm = readFileSync(path);
const compile_start = now();
const module = new WebAssembly.Module(wasm);
const compiled = now();
const stubs = {};
for (const { module: from, name } of WebAssembly.Module.imports(module))
  (stubs[from] ??= {})[name] = () => {};
const { exports } = new WebAssembly.Instance(module, stubs);
exports.__wasm_call_ctors?.();
const transliterate = 'lipi_new' in exports ? blood_module(exports) : rust_module(exports);
const instantiated = now();

if (mode === 'load') {
  const first = transliterate('namaste', 11, 1, 0);
  const called = now();
  transliterate('namaste', 11, 2, 0);
  const second = now();
  console.log(
    JSON.stringify({
      compile: compiled - compile_start,
      instantiate: instantiated - compiled,
      first_call: called - instantiated,
      next_script: second - called,
      memory: exports.memory.buffer.byteLength,
      ok: first === 'नमस्ते'
    })
  );
} else if (mode === 'check') {
  let [count, failed, hash] = [0, 0, 0];
  for (const file of ['check.bin', 'random.bin']) {
    for (const { from, to, options, input, expected } of read_cases(file)) {
      if (expected === null) continue;
      count++;
      if (transliterate(input, from, to, options) !== expected) failed++;
      // and with a surrogate that is alone (UTF-8 has none, so there is no expected output): both modules
      // have to print the same hash
      const at = (count * 7) % (input.length + 1);
      const broken = input.slice(0, at) + (count & 1 ? '\ud801' : '\udc01') + input.slice(at);
      const output = transliterate(broken, from, to, options);
      for (let i = 0; i < output.length; i++)
        hash = (Math.imul(hash, 31) + output.charCodeAt(i)) | 0;
    }
  }
  console.log(JSON.stringify({ count, failed, surrogates: (hash >>> 0).toString(16) }));
  process.exitCode = failed ? 1 : 0;
} else {
  const cases = read_cases(corpus);
  const pass = () => {
    let total = 0;
    for (const { from, to, options, input } of cases)
      total += transliterate(input, from, to, options).length;
    return total;
  };
  for (let i = 0; i < 20; i++) pass();
  const times = [];
  let total = 0;
  for (let i = 0; i < +passes; i++) {
    const start = now();
    total = pass();
    times.push(now() - start);
  }
  times.sort((a, b) => a - b);
  console.log(JSON.stringify({ min: times[0], median: times[times.length >> 1], total }));
}
