// Converts the YAML test data (`test_data/`) to JSON for the Zig tests and benchmarks, which read
// it with `std.json` (Zig's std has no YAML parser). Run by `zig build test` / `zig build bench`:
//
//   bun scripts/yaml_to_json.ts <test_data dir> <output dir>
//
// It writes three files, each an array of `{ file, cases }` (sorted by file path):
//
// - `transliteration.json`: `test_data/transliteration/**/*.yaml`
// - `typing.json`: `test_data/typing/*.yaml` (not the `context` folder)
// - `typing_context.json`: `test_data/typing/context/*.yaml`
//
// The `index` of a case is a number or a string in the YAML, it is written as a string.

import fs from 'node:fs';
import path from 'node:path';

const [testDataDir, outDir] = process.argv.slice(2);
if (!testDataDir || !outDir) {
  console.error('usage: bun scripts/yaml_to_json.ts <test_data dir> <output dir>');
  process.exit(2);
}

function listYaml(dir: string, skipDirs: string[] = []): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skipDirs.includes(entry.name)) out.push(...listYaml(p, skipDirs));
    } else if (entry.name.endsWith('.yaml')) {
      out.push(p);
    }
  }
  return out;
}

function convert(dir: string, outFile: string, skipDirs: string[] = []) {
  const files = listYaml(dir, skipDirs).sort();
  if (files.length === 0) {
    console.error(`no YAML files in ${dir} (run \`bun run gen:test-data\` from the repo root)`);
    process.exit(1);
  }
  const suites = files.map((file) => {
    const cases = Bun.YAML.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>[] | null;
    return {
      file: path.relative(dir, file),
      cases: (cases ?? []).map((c) => ({ ...c, index: String(c.index) }))
    };
  });
  fs.writeFileSync(path.join(outDir, outFile), JSON.stringify(suites));
}

fs.mkdirSync(outDir, { recursive: true });
convert(path.join(testDataDir, 'transliteration'), 'transliteration.json');
convert(path.join(testDataDir, 'typing'), 'typing.json', ['context']);
convert(path.join(testDataDir, 'typing', 'context'), 'typing_context.json');
