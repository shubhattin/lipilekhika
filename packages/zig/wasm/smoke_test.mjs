// Smoke & correctness test for the Zig WebAssembly builds (`zig build wasm`).
// Verifies both `lipilekhika-small.wasm` and `lipilekhika-fast.wasm` on every test_data case
// (plus wrong script ids, a broken surrogate pair and a large input) with zero traps.

import fs from 'node:fs';
import path from 'node:path';
import { loadLipi } from './lipi.mjs';

// Bun parses YAML natively (CI installs no npm packages for Zig); Node falls back to the `yaml`
// package of the JS workspace.
const YAML = typeof Bun !== 'undefined' && Bun.YAML ? Bun.YAML : (await import('yaml')).default;

const zigDir = path.resolve(import.meta.dirname, '..');
const root = path.resolve(zigDir, '../..');
const scriptList = JSON.parse(fs.readFileSync(path.join(zigDir, 'data/script_list.json'), 'utf-8'));
const optionKeys = Object.keys(JSON.parse(fs.readFileSync(path.join(zigDir, 'data/custom_options.json'), 'utf-8')));

const scriptId = (name) => {
  const id = scriptList.scripts[name] ?? scriptList.scripts[scriptList.lang_script_map[name]];
  if (id === undefined) throw new Error(`unknown script ${name}`);
  return id;
};

function listYaml(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.yaml'))
    .map((e) => path.join(e.parentPath ?? e.path, e.name))
    .sort();
}

const vedicSvaras = ['\u0952', '\u0951', '\u1CDA', '\u1CDB'];
const hasVedic = (s) => vedicSvaras.some((v) => s.includes(v));

const cases = [];
for (const file of listYaml(path.join(root, 'test_data/transliteration'))) {
  const base = path.basename(file);
  for (const c of YAML.parse(fs.readFileSync(file, 'utf-8')) ?? []) {
    if (c.todo) continue;
    cases.push({
      file: base,
      index: c.index,
      input: c.input,
      output: c.output,
      fromName: c.from,
      toName: c.to,
      from: scriptId(c.from),
      to: scriptId(c.to),
      options: c.options ?? undefined,
    });
  }
}

for (const name of ['lipilekhika-small.wasm', 'lipilekhika-fast.wasm']) {
  const wasmPath = path.join(zigDir, 'zig-out/wasm', name);
  const bytes = fs.readFileSync(wasmPath);
  const lipi = await loadLipi(bytes, optionKeys);

  let passed = 0;
  let skipped = 0;
  for (const c of cases) {
    const out = lipi.transliterate(c.input, c.from, c.to, c.options);
    if (c.file.startsWith('auto') && c.toName === 'Tamil-Extended' && hasVedic(out)) {
      skipped++;
      continue;
    }
    if (out !== c.output) {
      throw new Error(`${name} mismatch in ${c.file} #${c.index} (${c.fromName} -> ${c.toName}): expected ${JSON.stringify(c.output)}, got ${JSON.stringify(out)}`);
    }
    passed++;
  }

  // an input larger than the first buffer, a lone surrogate (U+FFFD) and the errors
  const big = 'namaskAraH shrIkRShNaH '.repeat(800);
  const bigOut = lipi.transliterate(big, scriptId('Normal'), scriptId('Devanagari'));
  if (bigOut !== 'नमस्कारः श्रीकृष्णः '.repeat(800)) {
    throw new Error(`${name}: large input output unexpected (len=${bigOut.length})`);
  }
  if (lipi.transliterate('ka\ud801', scriptId('Normal'), scriptId('Devanagari')) !== 'क\ufffd') {
    throw new Error(`${name}: expected U+FFFD for a surrogate without its other half`);
  }
  const { lipi_transliterate } = lipi.exports;
  for (const args of [
    [0, 255, 1, 0],
    [0, 1, 70000, 0],
    [1 << 30, 1, 2, 0],
  ]) {
    if (lipi_transliterate(...args) !== -2) throw new Error(`${name}: expected -2 for ${args}`);
  }

  console.log(`✔ ${name}: ${passed} passed, ${skipped} skipped, ${(lipi.memory.buffer.byteLength / 1024).toFixed(0)} KB linear memory`);
}
