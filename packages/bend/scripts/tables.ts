// Writes what the Bend program reads: one file of `u32` words with the tables of all scripts, and the cases.
//   bun scripts/tables.ts CASES.bin OUT.words
//
// Bend has no bytes and no text that is fast to index, so the script data (`script_data.txt`, which Rust and
// Go embed) is decoded here, the same way as `packages/rust/src/script_data/decode.rs` and `usual_chars.rs`
// do. A character is one word. The cases are the ones of `packages/blood/scripts/corpus.ts` and of the
// `random` mode of the Rust program there, without typing and custom options, which the port does not have.
import { join } from 'node:path';

/** The words of a script: `(1 + its place) * STRIDE` is where they start. In them: */
const STRIDE = 8192;
const OTHERS = 64; // [character, first, krama] of the characters outside of ASCII and the block
const FIRST = 512; // by index: the entry that a character starts, or `KRAMA |` its krama
const KRAMA_OF = 768; // by index: the first krama with this text
const ITEMS = 1024; // by index: the action of the usual loop
const KRAMAS = 1536; // 8 words each: length | after a vyanjana << 8 | superscript << 16, characters
const ENTRIES = 2560; // 8 words each, see `entry_words`
const ALPHABETIC = 25 * STRIDE; // a bit for each character below 2^18
const CASES = 26 * STRIDE; // 8 words each: from, to, input start and end, expected start and end

const NONE = 0xffffffff;
const EMPTY = 0xffff;
const SKIP = 0xfffe;
const DIRECT = 0x8000;
const KRAMA_COUNT = 117;
const [HALANT, NUQTA, SCHWA] = [49, 50, 1];
const NO_INDEX = 256;
const [TAKES_JOINER, IS_VYANJANA, NEXT_NO_INDEX, COPY, IS_VOWEL_KEY, SLOW] = [
  1 << 24,
  1 << 25,
  1 << 26,
  1 << 28,
  1 << 29,
  1 << 30
];
const [NOTHING, ANYA, VYANJANA, MATRA, SVARA] = [0, 1, 2, 3, 4];

type Text = number[];
type Entry = {
  text: Text;
  kramas: number[];
  has_krama: boolean;
  kind: number;
  next: [number, number][];
  parent: number;
};

const root = join(import.meta.dir, '../../rust/src/generated/script_data.txt');
const lines = (await Bun.file(root).text()).split('\n');
const chars = (text: string): Text => [...text].map((c) => c.codePointAt(0)!);
const compare = (a: Text, b: Text) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};
const same = (a: Text, b: Text) => compare(a, b) === 0;
const items = (text: string, separator: string) => (text === '' ? [] : text.split(separator));
const kind_of = (krama: number) =>
  krama >= 1 && krama <= 44
    ? krama & 1
      ? SVARA
      : MATRA
    : krama >= 52 && krama <= 100
      ? VYANJANA
      : NOTHING;

const offsets = [1, 2].map((line) => {
  const list = items(lines[line], ',');
  return new Map([...lines[0]].slice(0, list.length).map((c, i) => [c.codePointAt(0)!, +list[i]]));
});

function decode(text: string, block: number): Text {
  if (block === 0) return chars(text);
  const input = chars(text);
  const output: Text = [];
  const of_block = (map: Map<number, number>, c: number) => (map.has(c) ? block + map.get(c)! : c);
  for (let i = 0; i < input.length; i++) {
    if (input[i] === 0x60) output.push(input[++i] ?? 0x60);
    else if (input[i] === 0x7e) output.push(of_block(offsets[1], input[++i] ?? 0x7e));
    else output.push(of_block(offsets[0], input[i]));
  }
  return output;
}

function kind_of_kramas(kramas: number[]) {
  const kinds = kramas.filter((k) => k !== -1).map(kind_of);
  if (kinds.includes(MATRA) && kinds.includes(VYANJANA)) return ANYA;
  return (kinds.includes(NOTHING) ? kinds.at(-1) : kinds[0]) ?? NOTHING;
}

function make_script(place: number) {
  const [flags, block_text, , krama_list, own = ''] = lines[3 + place].split(' ');
  const is_brahmic = flags !== '0';
  const own_block = parseInt(block_text, 16) || 0;
  const kramas = krama_list.split(',').map((text) => decode(text, own_block));
  if (kramas.length !== KRAMA_COUNT) throw new Error('kramas');
  const krama_with = (text: Text) => kramas.findIndex((krama) => same(krama, text));

  const entries: Entry[] = [];
  const find = (text: Text) => entries.findIndex((e) => same(e.text, text));
  const add = (text: Text) => {
    if (find(text) !== -1) return false;
    const krama = krama_with(text);
    entries.push({
      text,
      kramas: krama < 0 ? [] : [krama],
      has_krama: krama >= 0,
      kind: NOTHING,
      next: [],
      parent: NONE
    });
    return true;
  };
  for (const item of items(own, ',')) {
    const [text, list = '', kind = ''] = item.split(':');
    const entry = {
      text: decode(text, own_block),
      kramas: items(list, '/').map(Number),
      has_krama: list !== '',
      kind: +kind,
      next: [],
      parent: NONE
    };
    const at = find(entry.text);
    if (at < 0) entries.push(entry);
    else entries[at] = entry;
  }
  kramas.forEach((text, i) => {
    if (!(+flags >= 3 && i >= 37 && i <= 44) && text.length > 1) add(text);
  });
  for (const { text } of [...entries])
    for (let end = text.length - 1; end > 0 && add(text.slice(0, end)); end--);
  entries.sort((a, b) => compare(a.text, b.text));

  const block = (own_block || 0x1e00) >> 7;
  const first = new Map<number, number>();
  const set = (map: Map<number, number>, c: number, value: number) =>
    map.has(c) || map.set(c, value);
  for (const c of ' \n\r\t,!@?%') set(first, c.codePointAt(0)!, SKIP);
  entries.forEach((entry, i) => {
    const { text } = entry;
    if (!entry.has_krama) entry.kramas = krama_with(text) < 0 ? [] : [krama_with(text)];
    if (entry.kind === NOTHING) entry.kind = kind_of_kramas(entry.kramas);
    if (text.length === 1) set(first, text[0], i);
    entry.parent = text.length > 1 ? find(text.slice(0, -1)) : NONE;
    if (entry.parent !== NONE) entries[entry.parent].next.push([text.at(-1)!, i]);
  });
  const krama_of = new Map<number, number>();
  kramas.forEach((text, i) => {
    if (text.length !== 1) return;
    set(first, text[0], i | DIRECT);
    set(krama_of, text[0], i);
  });
  set(first, 0x7e, SKIP);

  const one = (text: Text) => {
    if (text.length > 1) throw new Error(`${place}: a sign of several characters`);
    return text[0] ?? 0;
  };
  const halant = is_brahmic ? one(kramas[HALANT]) : 0;
  const nuqta = is_brahmic ? one(kramas[NUQTA]) : 0;
  const dead = !is_brahmic
    ? -1
    : entries.findIndex(
        (e) =>
          e.has_krama &&
          e.kramas.length === 1 &&
          kind_of(e.kramas[0]) !== VYANJANA &&
          e.text.length === 2 &&
          e.text[1] === halant &&
          kind_of(krama_of.get(e.text[0]) ?? -1) === VYANJANA
      );
  const usual_block = is_brahmic && block >= 0x10 && block < 0x1b0 ? block : NONE;

  const krama_item = (krama: number) => {
    const text = kramas[krama];
    const is_halant = krama === HALANT || (is_brahmic && same(text, [halant]));
    const kind = kind_of(krama);
    const bits =
      kind === VYANJANA
        ? TAKES_JOINER | IS_VYANJANA
        : kind === MATRA
          ? is_brahmic
            ? 0
            : SLOW
          : kind === SVARA && !is_brahmic
            ? IS_VOWEL_KEY
            : is_halant
              ? is_brahmic
                ? 0
                : SLOW
              : is_brahmic && same(text, nuqta ? [nuqta] : [])
                ? SLOW
                : TAKES_JOINER;
    return bits | (krama << 16);
  };
  const usual_index = (c: number) =>
    c < 0x80 ? c : c >> 7 === usual_block ? 0x80 | (c & 0x7f) : NO_INDEX;
  const entry_item = (entry: Entry, i: number) => {
    const [krama] = entry.kramas;
    const is_usual =
      entry.kramas.length === 1 && (krama > 0 || (krama === 0 && entry.text.length === 1));
    let item = is_usual && entry.kind === kind_of(krama) ? krama_item(krama) : SLOW;
    const targets: number[] = [];
    for (const [c, target] of entry.next) {
      const index = usual_index(c);
      if (index === NO_INDEX) item |= NEXT_NO_INDEX;
      else if (targets.length < 2) item |= index << (8 * (targets.push(target) - 1));
      else item |= SLOW;
    }
    return [i === dead ? item | SLOW : item, (targets[0] ?? 0) | ((targets[1] ?? 0) << 16)];
  };

  const words = new Uint32Array(STRIDE);
  const is_tamil_ext = place === 3;
  words.set([
    +is_brahmic | (+is_tamil_ext << 1) | (+(place >= 20) << 2),
    block,
    usual_block,
    halant,
    nuqta,
    one(kramas[is_brahmic ? HALANT : SCHWA]),
    dead < 0 ? NONE : dead
  ]);
  const index = (c: number) => (c < 0x80 ? c : c >> 7 === block ? 0x80 | (c & 0x7f) : -1);
  words.fill(EMPTY, FIRST, ITEMS);
  const others = new Set<number>();
  for (const [c, value] of first) index(c) < 0 ? others.add(c) : (words[FIRST + index(c)] = value);
  for (const [c, value] of krama_of)
    index(c) < 0 ? others.add(c) : (words[KRAMA_OF + index(c)] = value);
  words[7] = others.size;
  if (OTHERS + others.size * 3 > FIRST) throw new Error('others');
  [...others].forEach((c, i) =>
    words.set([c, first.get(c) ?? EMPTY, krama_of.get(c) ?? EMPTY], OTHERS + i * 3)
  );

  const entry_items = entries.map(entry_item);
  words.fill(SLOW, ITEMS, KRAMAS);
  for (let i = 1; i < (usual_block === NONE ? 0x80 : 0x100); i++) {
    const value = first.get(i < 0x80 ? i : (usual_block << 7) | (i & 0x7f)) ?? EMPTY;
    if (value >= SKIP) {
      if (i < 0x80) words[ITEMS + i] = COPY | TAKES_JOINER;
    } else if (value >= DIRECT) words[ITEMS + i] = krama_item(value & 0x7fff);
    else words[ITEMS + i] = entry_items[value][0];
  }
  kramas.forEach((text, i) => {
    if (text.length > 7) throw new Error('a krama of more than 7 characters');
    const is_svara = is_brahmic && kind_of(i) === SVARA;
    const after = i + (is_svara ? (i >= 3 && same(text, kramas[i - 2]) ? -1 : 1) : 0);
    const is_superscript = [0xb2, 0xb3, 0x2074].includes(text.at(-1) ?? 0);
    words.set([text.length | (after << 8) | (+is_superscript << 16), ...text], KRAMAS + i * 8);
  });
  let pool = ENTRIES + entries.length * 8;
  const put = (list: number[]) => {
    const at = pool;
    if (at + list.length > STRIDE) throw new Error(`${place}: too many entries`);
    words.set(list, at);
    pool += list.length;
    return at;
  };
  entries.forEach((entry, i) => {
    const { kramas: list, text } = entry;
    const krama = (n: number) => (list[n] ?? -1) & 0xffff;
    const is_read = entry.has_krama && list.length > 0 && !list.includes(-1);
    // the item, its two targets, kind | has a krama | is fully read | how many kramas | how many characters,
    // the kramas (16 bits each), the parent, the texts that continue it ([character, entry]), its text
    words.set(
      [
        ...entry_items[i],
        entry.kind |
          (+entry.has_krama << 3) |
          (+is_read << 4) |
          (list.length << 5) |
          (text.length << 16),
        krama(0) | (krama(1) << 16),
        krama(2) | (krama(3) << 16),
        krama(4) | ((entry.parent & 0xffff) << 16),
        put(entry.next.flat()) | (entry.next.length << 16),
        put(text)
      ],
      ENTRIES + i * 8
    );
  });
  return words;
}

const [cases_path, out_path] = process.argv.slice(2);
const IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 21, 22, 23, 24, 25];
const data = Buffer.from(await Bun.file(cases_path).arrayBuffer());
const cases: { from: number; to: number; input: Text; expected: Text | null }[] = [];
let at = 4;
const text = () => {
  const end = at + 4 + data.readUInt32LE(at);
  const value = data.toString('utf8', at + 4, end);
  at = end;
  return chars(value);
};
for (let i = data.readUInt32LE(0); i > 0; i--) {
  const [from, to, flags, options] = [
    data[at],
    data[at + 1],
    data.readUInt16LE(at + 2),
    data.readUInt32LE(at + 4)
  ];
  at += 8;
  const [input, expected] = [text(), text()];
  if (flags & 1 || options !== 0 || from === to) continue;
  cases.push({
    from: IDS.indexOf(from) + 1,
    to: IDS.indexOf(to) + 1,
    input,
    expected: flags & 8 ? expected : null
  });
}
const size =
  CASES +
  cases.length * 8 +
  1 +
  cases.reduce((sum, c) => sum + c.input.length + 1 + (c.expected ? c.expected.length + 1 : 0), 0);
const image = new Uint32Array(size);
image[0] = cases.length;
image[1] = size;
for (let place = 0; place < 24; place++) image.set(make_script(place), (place + 1) * STRIDE);
for (let c = 0; c < 0x40000; c++) {
  if (/\p{Alphabetic}/u.test(String.fromCodePoint(c)))
    image[ALPHABETIC + (c >> 5)] |= 1 << (c & 31);
}
// (before and after every text is `NONE`: reading a character past either end needs no check)
let end = CASES + cases.length * 8;
image[end++] = NONE;
const put_text = (text: Text) => {
  const start = end;
  image.set(text, start);
  end += text.length;
  image[end++] = NONE;
  return [start, end - 1];
};
cases.forEach(({ from, to, input, expected }, i) => {
  const bounds = [...put_text(input), ...(expected ? put_text(expected) : [NONE, NONE])];
  image.set([from * STRIDE, to * STRIDE, ...bounds], CASES + i * 8);
});
await Bun.write(out_path, image);
console.log(`${cases.length} cases, ${size} words`);
