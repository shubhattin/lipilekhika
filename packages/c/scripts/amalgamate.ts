// Writes the library as two files to add to a project, `lipilekhika.c` and `lipilekhika.h` (and the
// C++ header as it is): every `#include "..."` is replaced by the file. The release has them.
//
//   bun scripts/amalgamate.ts <output folder>

import fs from 'node:fs';
import path from 'node:path';

const out_dir = process.argv[2];
if (!out_dir) throw new Error('usage: bun amalgamate.ts <output folder>');
const root = path.resolve(import.meta.dir, '..');
const LICENCE = fs.readFileSync(path.join(root, 'LICENCE'), 'utf-8').trim();

/** The engine is included twice on purpose, everything else has an include guard: once is enough */
const INCLUDED_TWICE = 'engine.h';

function inline(file: string, done: Set<string>, kept: string[]): string {
  if (path.basename(file) !== INCLUDED_TWICE && done.has(file)) return '';
  done.add(file);
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .map((line) => {
      const included = line.match(/^#include "(.+)"$/)?.[1];
      if (!included || kept.includes(included)) return line;
      const found = [path.dirname(file), path.join(root, 'include')]
        .map((folder) => path.join(folder, included))
        .find((candidate) => fs.existsSync(candidate));
      if (!found) throw new Error(`${file}: ${included} was not found`);
      return inline(found, done, kept).trimEnd();
    })
    .join('\n');
}

const write = (name: string, text: string) => {
  const header = `/*\n${LICENCE.replace(/^/gm, ' * ').replace(/ +$/gm, '')}\n */\n`;
  fs.writeFileSync(path.join(out_dir, name), header + text);
  console.log(`${name}: ${((header.length + text.length) / 1024).toFixed(0)} KB`);
};

fs.mkdirSync(out_dir, { recursive: true });
write('lipilekhika.h', inline(path.join(root, 'include/lipilekhika.h'), new Set(), []));
write(
  'lipilekhika.c',
  inline(path.join(root, 'src/lipilekhika.c'), new Set(), ['lipilekhika.h'])
);
write('lipilekhika.hpp', fs.readFileSync(path.join(root, 'include/lipilekhika.hpp'), 'utf-8'));
