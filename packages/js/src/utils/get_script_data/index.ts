import type { script_list_type } from '../../utils/lang_list';
import {
  BRAHMIC_ALPHABET,
  BRAHMIC_EXT_OFFSETS,
  BRAHMIC_OFFSETS,
  SCRIPT_DATA,
  TYPING_MAP_DATA
} from '../../script_data';
import {
  CharIndexTable,
  DIRECT_KRAMA_FLAG,
  SKIP_CHAR_TAG,
  prev_index,
  single_code_point
} from './char_table';
import type { UsualChars } from './usual_chars';

// The kinds of a krama (`ListKind`)
export const LIST_KIND_NONE = 0;
export const LIST_KIND_ANYA = 1;
export const LIST_KIND_VYANJANA = 2;
export const LIST_KIND_MATRA = 3;
export const LIST_KIND_SVARA = 4;

// Fixed Brahmic krama layout indices (verified at generation time by `make_output_script_data.ts`)
const KRAMA_SCHWA_IDX = 1;
const KRAMA_SVARA_MATRA_START = 1;
const KRAMA_SVARA_MATRA_END = 44;
export const KRAMA_HALANT_IDX = 49;
const KRAMA_NUQTA_IDX = 50;
const KRAMA_VYANJANA_START = 52;
const KRAMA_VYANJANA_END = 100;
/** The vocalic r and l, up to `KRAMA_SVARA_MATRA_END` */
const KRAMA_VOCALIC_START = 37;

/** The `LIST_KIND_*` of a krama in every brahmic script (a svara, then its mAtrA) */
export const brahmic_krama_kind = (krama_index: number): number => {
  if (krama_index >= KRAMA_SVARA_MATRA_START && krama_index <= KRAMA_SVARA_MATRA_END)
    return krama_index % 2 === 1 ? LIST_KIND_SVARA : LIST_KIND_MATRA;
  const is_vyanjana = krama_index >= KRAMA_VYANJANA_START && krama_index <= KRAMA_VYANJANA_END;
  return is_vyanjana ? LIST_KIND_VYANJANA : LIST_KIND_NONE;
};

/** The kind of a text which is read as `krama` */
function kind_of(krama: readonly number[]): number {
  const kinds = krama.filter((krama_index) => krama_index !== -1).map(brahmic_krama_kind);
  if (kinds.includes(LIST_KIND_MATRA) && kinds.includes(LIST_KIND_VYANJANA)) return LIST_KIND_ANYA;
  return (kinds.includes(LIST_KIND_NONE) ? kinds.at(-1) : kinds[0]) ?? LIST_KIND_NONE;
}

/**
 * Texts and the krama they are read as: the texts of a script which are not a krama text of one
 * character, or the keys of a typing map. The longest text is found from the first character on
 * by following `next_cps`.
 */
export type TextMap = {
  texts: string[];
  /** The kramas of each text, `-1` in it: only the start of longer texts. Without any of its own
   * (`has_krama`) it is the krama with the same text, or empty if there is none. */
  kramas: (readonly number[])[];
  has_krama: boolean[];
  /** The kind of each text: the one of its kramas, if the data has no other one */
  kinds: Uint8Array;
  /** The characters that continue each text to a longer one, and the index of that text. `null` if
   * there are none. */
  next_cps: (number[] | null)[];
  next_targets: (number[] | null)[];
  /** text -> index */
  by_text: Map<string, number>;
  /** What a character starts: a text of the map, a krama text of one character, or it is copied */
  chars: CharIndexTable;
};

/** The keys of typing. Shared by the scripts with the same `typing_map_ref`. */
export type TypingMap = TextMap & {
  /** Index in `custom_chars` of the characters only this script has, else `-1` */
  custom_back_ref: Int16Array;
  /** The text of each, the index of its key in the map (`null` if none) and its kind */
  custom_chars: [text: string, back_ref: number | null, kind: number][];
};

/** The data of a script, with the tables used to look things up in it */
export type ScriptData = {
  script_name: script_list_type;
  script_type: 'brahmic' | 'other';
  is_tamil_ext: boolean;
  /** `''` if it is not a brahmic script */
  halant: string;
  /** `null` if it has none, or is not a brahmic script */
  nuqta: string | null;
  /** The inherent vowel is not read at the end of a word (brahmic) */
  schwa_property: boolean;
  /** The inherent vowel, `''` in a brahmic script */
  schwa_character: string;
  typing_map_ref: string;
  /** Built on first use, see `typing_map_of` */
  typing_map: TypingMap | null;
  map: TextMap;
  /** Index in `map` of a sign written as a consonant + halant (the Tamil anusvAra
   * ம்), `-1` if the script has none. Where the sign cannot be it is that consonant + halant. */
  dead_consonant_sign_index: number;
  /** The text of each krama. The same index is the same letter in every script. */
  krama_texts: string[];
  /** krama text -> index (first index wins) */
  krama_by_text: Map<string, number>;
  /** The UTF-16 units of the krama texts, 8 per krama (`krama_lengths` of them are used) */
  krama_units: Uint16Array;
  krama_lengths: Uint8Array;
  /** The unit of the krama texts of one unit, `0` for the others */
  single_units: Uint16Array;
  /** `LIST_KIND_*` of each krama (brahmic scripts) */
  krama_kinds: Uint8Array;
  /** The krama of the mAtrA of each svara, `-1` for the others */
  krama_matra_idx: Int16Array;
  /** The action table of the usual characters (`usual_chars_of`), built on first use */
  usual_chars: UsualChars | null;
};

/** Text of the block of a script: an offset in the block is one character of the alphabet, or
 * `~` and one, and `` ` `` is before a character which is not an offset */
export const decodeBrahmicText = (text: string, base: number): string => {
  if (base === 0) return text;
  let decoded = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '`') {
      decoded += text[++i];
      continue;
    }
    const offsets = char === '~' ? BRAHMIC_EXT_OFFSETS : BRAHMIC_OFFSETS;
    const index = BRAHMIC_ALPHABET.indexOf(char === '~' ? text[++i] : char);
    decoded += index === -1 ? char : String.fromCodePoint(base + offsets[index]);
  }
  return decoded;
};

type MapEntry = [text: string, krama: number[] | null, kind: number, back_ref: number];

/** `text:krama/krama:kind:back_ref,...`, the empty fields at the end are left out */
const decode_entries = (data: string, base: number): MapEntry[] =>
  data === ''
    ? []
    : data.split(',').map((item) => {
        const [text, krama, kind, back_ref] = item.split(':');
        return [
          decodeBrahmicText(text, base),
          krama ? krama.split('/').map(Number) : null,
          Number(kind || LIST_KIND_NONE),
          Number(back_ref || -1)
        ];
      });

const sort_entries = (entries: MapEntry[]) =>
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

const prefix_of = (text: string) => text.slice(0, Math.max(prev_index(text, text.length), 0));

/** (first index wins) */
const index_by_text = (texts: readonly string[]) => {
  const map = new Map<string, number>();
  texts.forEach((text, i) => {
    if (!map.has(text)) map.set(text, i);
  });
  return map;
};

/** Blank spaces and punctuation: never looked up, copied as they are */
const SKIP_CHARS = ' \n\r\t,!@?%';

/**
 * @param krama_texts of the script the texts are in (`Normal` for the keys of a typing map)
 * @param krama_by_text of the same
 */
const build_text_map = (
  entries: MapEntry[],
  krama_texts: string[],
  krama_by_text: Map<string, number>,
  main_block_id: number
): TextMap => {
  const texts = entries.map(([text]) => text);
  const kramas = entries.map(([text, krama]) => {
    const krama_index = krama_by_text.get(text);
    return krama ?? (krama_index === undefined ? [] : [krama_index]);
  });
  const by_text = index_by_text(texts);
  const next_cps: (number[] | null)[] = texts.map(() => null);
  const next_targets: (number[] | null)[] = texts.map(() => null);
  const chars = new CharIndexTable(main_block_id);
  for (const char of SKIP_CHARS) chars.add(char.charCodeAt(0), SKIP_CHAR_TAG);
  texts.forEach((text, i) => {
    chars.add(single_code_point(text), i);
    const prefix = prefix_of(text);
    const index = prefix === '' ? undefined : by_text.get(prefix);
    if (index === undefined) return;
    (next_cps[index] ??= []).push(text.codePointAt(prefix.length)!);
    (next_targets[index] ??= []).push(i);
  });
  krama_texts.forEach((text, i) => chars.add(single_code_point(text), i | DIRECT_KRAMA_FLAG));
  // (a letter in some romanization schemes)
  chars.add(0x7e /* ~ */, SKIP_CHAR_TAG);
  return {
    texts,
    kramas,
    has_krama: entries.map(([, krama]) => krama !== null),
    kinds: Uint8Array.from(entries, ([, , kind], i) => kind || kind_of(kramas[i])),
    next_cps,
    next_targets,
    by_text,
    chars
  };
};

/** Format: `flags base typing_map_ref krama_texts map` (`base` in hex, flags: `0` not a brahmic
 * script, `1`, `2` with the schwa property, `3` and `4` the same without letters for the vocalic r
 * and l) */
const decode_script_data = (script_name: script_list_type): ScriptData => {
  const [flags, base_hex, typing_map_ref, krama_data, map_data] =
    SCRIPT_DATA[script_name].split(' ');
  const base = base_hex === '' ? 0 : parseInt(base_hex, 16);
  const is_brahmic = flags !== '0';

  const krama_texts = decodeBrahmicText(krama_data, base).split(',');
  const krama_by_text = index_by_text(krama_texts);
  const count = krama_texts.length;
  const krama_units = new Uint16Array(count << 3);
  const krama_lengths = Uint8Array.from(krama_texts, (text) => text.length);
  const single_units = new Uint16Array(count);
  const krama_kinds = new Uint8Array(count);
  const krama_matra_idx = new Int16Array(count).fill(-1);
  const halant = is_brahmic ? krama_texts[KRAMA_HALANT_IDX] : '';
  const nuqta = (is_brahmic && krama_texts[KRAMA_NUQTA_IDX]) || null;
  krama_texts.forEach((text, i) => {
    for (let j = 0; j < text.length; j++) krama_units[(i << 3) + j] = text.charCodeAt(j);
    if (text.length === 1) single_units[i] = text.charCodeAt(0);
    if (!is_brahmic) return;
    krama_kinds[i] = brahmic_krama_kind(i);
    // In the canonical layout (`1..=44`), every svara sits at an odd index `i` with its mAtrA at
    // `i + 1`. When a script writes a short and long vowel identically (`text === krama_texts[i - 2]`,
    // e.g. Devanagari short `e`/`o` reusing `E`/`O`), point to the earlier mAtrA at `i - 1`.
    if (krama_kinds[i] === LIST_KIND_SVARA)
      krama_matra_idx[i] = i >= 3 && text === krama_texts[i - 2] ? i - 1 : i + 1;
  });

  const entries = decode_entries(map_data, base);
  const texts = new Set(entries.map(([text]) => text));
  // To keep the embedded script data compact (~16 KB), the generator omits two kinds of entries
  // that are reconstructed losslessly here:
  // 1. Multi-character krama texts (e.g. `kh`, `ai`) that simply map to their own krama index
  //    (except vocalic r/l on scripts with flags > 2 like Tamil, where ரு is ர + ு, not ऋ).
  krama_texts.forEach((text, i) => {
    if (prefix_of(text) === '' || texts.has(text)) return;
    if (Number(flags) > 2 && i >= KRAMA_VOCALIC_START && i <= KRAMA_SVARA_MATRA_END) return;
    texts.add(text);
    entries.push([text, [i], LIST_KIND_NONE, -1]);
  });
  // 2. Intermediate ancestor prefixes of longer entries (e.g. `kS` before `kSh`), needed so the
  //    character-by-character trie walk can reach them. Note: iterating `entries` while pushing
  //    new prefixes intentionally visits newly added prefixes too, walking all the way down to
  //    length 1.
  for (const [text] of entries) {
    const prefix = prefix_of(text);
    if (prefix === '' || texts.has(prefix)) continue;
    texts.add(prefix);
    const krama = krama_by_text.get(prefix);
    entries.push([prefix, krama === undefined ? null : [krama], LIST_KIND_NONE, -1]);
  }
  const map = build_text_map(sort_entries(entries), krama_texts, krama_by_text, base >> 7);

  const is_consonant = (text: string) =>
    single_code_point(text) !== -1 && krama_kinds[krama_by_text.get(text)!] === LIST_KIND_VYANJANA;
  return {
    script_name,
    script_type: is_brahmic ? 'brahmic' : 'other',
    is_tamil_ext: script_name === 'Tamil-Extended',
    halant,
    nuqta,
    schwa_property: is_brahmic && Number(flags) % 2 === 0,
    schwa_character: is_brahmic ? '' : krama_texts[KRAMA_SCHWA_IDX],
    typing_map_ref,
    typing_map: null,
    map,
    dead_consonant_sign_index: is_brahmic
      ? map.texts.findIndex(
          (text, i) =>
            map.has_krama[i] &&
            map.kramas[i].length === 1 &&
            krama_kinds[map.kramas[i][0]] !== LIST_KIND_VYANJANA &&
            text.endsWith(halant) &&
            is_consonant(text.slice(0, -halant.length))
        )
      : -1,
    krama_texts,
    krama_by_text,
    krama_units,
    krama_lengths,
    single_units,
    krama_kinds,
    krama_matra_idx,
    usual_chars: null
  };
};

/** Format: `parent_ref entries custom_chars`, the entries are added to the ones of the parent */
const decode_typing_entries = (ref: string): MapEntry[] => {
  const [parent_ref, data] = TYPING_MAP_DATA[ref].split(' ');
  const entries = decode_entries(data, 0);
  if (parent_ref === '') return entries;
  const merged = [...decode_typing_entries(parent_ref), ...entries];
  return sort_entries([...new Map(merged.map((entry) => [entry[0], entry])).values()]);
};

const decode_typing_map = (ref: string): TypingMap => {
  const entries = ref === '' ? [] : decode_typing_entries(ref);
  const custom_data = ref === '' ? '' : TYPING_MAP_DATA[ref].split(' ')[2];
  const normal = getScriptData('Normal');
  return {
    ...build_text_map(entries, normal.krama_texts, normal.krama_by_text, 0),
    custom_back_ref: Int16Array.from(entries, ([, , , back_ref]) => back_ref),
    custom_chars:
      custom_data === ''
        ? []
        : custom_data.split(',').map((item) => {
            const [text, back_ref, kind] = item.split(':');
            return [text, back_ref ? Number(back_ref) : null, Number(kind || LIST_KIND_NONE)];
          })
  };
};

const SCRIPTS = new Map<string, ScriptData>();
const TYPING_MAPS = new Map<string, TypingMap>();

/**
 * The data of a script. The data of all scripts is embedded in the package (`src/script_data`,
 * generated by `make-script-data`) in a compact encoded form: each script is decoded and its
 * lookup tables are built on its first use, so unused scripts cost no startup time or memory.
 */
export const getScriptData = (script_name: script_list_type): ScriptData => {
  let script_data = SCRIPTS.get(script_name);
  if (script_data === undefined)
    SCRIPTS.set(script_name, (script_data = decode_script_data(script_name)));
  return script_data;
};

/**
 * The typing map of a script (with no keys for `Normal`). It is only needed for typing and the
 * options which use the typing characters, so the other uses of a script never build it.
 */
export const typing_map_of = (script_data: ScriptData): TypingMap => {
  if (script_data.typing_map !== null) return script_data.typing_map;
  const ref = script_data.typing_map_ref;
  let typing_map = TYPING_MAPS.get(ref);
  if (typing_map === undefined) TYPING_MAPS.set(ref, (typing_map = decode_typing_map(ref)));
  return (script_data.typing_map = typing_map);
};
