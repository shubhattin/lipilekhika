// Writes the cases of `test_data/` (YAML) as lines of tab separated fields, for the C tests and
// benchmarks: `transliteration.tsv` and `typing.tsv`. CMake runs it before the tests.
//
//   bun scripts/gen_test_cases.ts <output folder>

import fs from 'node:fs';
import path from 'node:path';

const out_dir = process.argv[2];
if (!out_dir) throw new Error('usage: bun gen_test_cases.ts <output folder>');
const root = path.resolve(import.meta.dir, '../../../test_data');

const cases = (folder: string) =>
  fs
    .readdirSync(path.join(root, folder), { recursive: true, encoding: 'utf-8' })
    .filter((file) => file.endsWith('.yaml') && !file.startsWith('context'))
    .sort()
    .flatMap((file) => {
      const text = fs.readFileSync(path.join(root, folder, file), 'utf-8');
      // biome-ignore lint: the shape of the cases is checked by the fields that are read
      const items = (Bun.YAML.parse(text) ?? []) as any[];
      return items
        .filter((item) => !item.todo)
        .map((item) => ({ ...item, at: `${file.replaceAll('\\', '/')}:${item.index}` }));
    });

const ESCAPES: Record<string, string> = { '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' };
const line = (fields: unknown[]) =>
  fields.map((field) => String(field ?? '').replace(/[\\\t\n\r]/g, (c) => ESCAPES[c])).join('\t');
const write = (name: string, lines: string[], at_least: number) => {
  if (lines.length < at_least) {
    throw new Error(`only ${lines.length} cases for ${name}: run \`bun run gen:test-data\` first`);
  }
  fs.writeFileSync(path.join(out_dir, name), lines.join('\n') + '\n');
  console.log(`${lines.length} cases in ${name}`);
};

fs.mkdirSync(out_dir, { recursive: true });
write(
  'transliteration.tsv',
  cases('transliteration').map((c) => {
    const options = Object.entries(c.options ?? {}).filter(([, value]) => value);
    return line([
      c.at,
      c.from,
      c.to,
      options.map(([key]) => key).join(','),
      c.reversible ? 1 : 0,
      c.input,
      c.output
    ]);
  }),
  5000
);
write(
  'typing.tsv',
  cases('typing').map((c) =>
    line([
      c.at,
      c.script,
      (c.options?.useNativeNumerals ?? true) ? 1 : 0,
      c.options?.includeInherentVowel ? 1 : 0,
      c.preserve_check ? 1 : 0,
      c.text,
      c.output
    ])
  ),
  50
);
