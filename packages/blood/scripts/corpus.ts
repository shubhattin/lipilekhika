// Writes the shared test data (`test_data`, run `bun run gen:test-data` in the repo root first) as two
// binary files that the Rust, Blood and WASM benchmarks read, so none of them needs a YAML parser:
// - `out/corpus.bin`: the 9,778 transliteration cases, for the timings
// - `out/check.bin`: these, all of them from Normal typed key by key, and the typing cases
//
// A file is: `u32` count, then for each case `u8` from, `u8` to (script ids), `u16` flags (1 typing, 2 ASCII
// numerals, 4 inherent vowel, 8 has an expected output), `u32` options, `u32` length + input, `u32` length +
// expected output (little-endian, UTF-8).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const here = join(import.meta.dir, '..');
const data = join(here, '..', '..', 'test_data');

const IDS: Record<string, number> = {
  Devanagari: 1,
  Telugu: 2,
  Tamil: 3,
  'Tamil-Extended': 4,
  Bengali: 5,
  Kannada: 6,
  Gujarati: 7,
  Malayalam: 8,
  Odia: 9,
  Sinhala: 10,
  Normal: 11,
  Romanized: 12,
  Gurumukhi: 13,
  Assamese: 14,
  'Purna-Devanagari': 15,
  Brahmi: 16,
  Granth: 17,
  Modi: 18,
  Sharada: 20,
  Siddham: 21,
  SLP1: 22,
  'Harvard-Kyoto': 23,
  ITRANS: 24,
  IAST: 25
};
const OPTIONS = [
  'all_to_normal:replace_pancham_varga_varna_with_n',
  'brahmic_to_brahmic:replace_pancham_varga_varna_with_anusvAra',
  'all_to_sinhala:use_conjunct_enabling_halant',
  'all_to_normal:remove_virAma_and_double_virAma',
  'all_to_normal:replace_avagraha_with_a',
  'normal_to_all:use_typing_chars',
  'all_to_normal:preserve_specific_chars',
  'normal_to_brahmic:include_inherent_vowel',
  'normal_to_brahmic:keep_ascii_numerals'
];
const LANGS: Record<string, string> = {
  English: 'Normal',
  Sanskrit: 'Devanagari',
  Hindi: 'Devanagari'
};

type Case = {
  from: number;
  to: number;
  flags: number;
  options: number;
  input: string;
  output: string;
};

const id = (name: string) => {
  const found = IDS[name] ?? IDS[LANGS[name]];
  if (!found) throw new Error(`unknown script ${name}`);
  return found;
};

async function read_yaml(pattern: string) {
  const files = [...new Bun.Glob(pattern).scanSync(data)].sort();
  const lists = await Promise.all(
    files.map(async (file) => {
      const cases = Bun.YAML.parse(await Bun.file(join(data, file)).text()) as any[];
      return cases.map((c) => ({ ...c, is_auto: /(^|\/)auto[^/]*$/.test(file) }));
    })
  );
  return lists.flat();
}

function encode(cases: Case[]) {
  const encoder = new TextEncoder();
  const texts = cases.map((c) => [encoder.encode(c.input), encoder.encode(c.output)]);
  const size = texts.reduce((sum, [a, b]) => sum + 16 + a.length + b.length, 4);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, cases.length, true);
  let at = 4;
  cases.forEach((c, i) => {
    bytes[at] = c.from;
    bytes[at + 1] = c.to;
    view.setUint16(at + 2, c.flags, true);
    view.setUint32(at + 4, c.options, true);
    at += 8;
    for (const text of texts[i]) {
      view.setUint32(at, text.length, true);
      bytes.set(text, at + 4);
      at += 4 + text.length;
    }
  });
  return bytes;
}

/** The tests of the Rust package skip these too: the older version put the Vedic svaras elsewhere */
const is_skipped = (c: any) =>
  c.todo || (c.is_auto && c.to === 'Tamil-Extended' && /[\u0951\u0952\u1cda\u1cdb]/.test(c.output));

const translit: Case[] = (await read_yaml('transliteration/**/*.yaml')).map((c) => ({
  from: id(c.from),
  to: id(c.to),
  flags: is_skipped(c) ? 0 : 8,
  options: Object.entries(c.options ?? {}).reduce((mask, [key, on]) => {
    if (!OPTIONS.includes(key)) throw new Error(`unknown option ${key}`);
    return on ? mask | (1 << OPTIONS.indexOf(key)) : mask;
  }, 0),
  input: String(c.input),
  output: String(c.output)
}));
const typed = translit
  .filter((c) => c.from === IDS.Normal)
  .map((c) => ({ ...c, flags: 1, options: 0, output: '' }));
const typing: Case[] = (await read_yaml('typing/*.yaml')).map((c) => ({
  from: IDS.Normal,
  to: id(c.script),
  flags:
    1 |
    (c.options?.useNativeNumerals === false ? 2 : 0) |
    (c.options?.includeInherentVowel ? 4 : 0) |
    (c.todo ? 0 : 8),
  options: 0,
  input: String(c.text),
  output: String(c.output)
}));
mkdirSync(join(here, 'out'), { recursive: true });
await Bun.write(join(here, 'out/corpus.bin'), encode(translit));
await Bun.write(join(here, 'out/check.bin'), encode([...translit, ...typed, ...typing]));
console.log(
  `${translit.length} transliteration, ${typed.length} typed, ${typing.length} typing cases`
);
