// Generates the script data of all packages: `bun run make-script-data` (from the repo root or
// from lipi_script_data). Paths are relative to this file, so it runs from any directory.
import * as fs from 'node:fs';
import path from 'node:path';
import { argv } from 'node:process';
import type { InputScriptInfoType } from './input_script_data_schema';
import type {
  CustomScriptCharEntry,
  KramaTextEntry,
  ListKind,
  OutputScriptData,
  TextToKramaMapEntry,
  TypingMapData,
  TypingTextToKramaMapEntry
} from './output_script_data_schema';
import {
  KramaKeysArray,
  KramaLabelsArray,
  kramaKeyIndex,
  kramaLabelIndex,
  resolveKramaKeysExtendedType,
  type KramaKeysExtendedType,
  type KramaKeysType
} from './krama_array_keys';
import chalk from 'chalk';
import { deepCopy, toUnicodeEscapes } from './utils/kry';
import { execSync } from 'child_process';
import { BMP_CODE_LAST_INDEX, LEAD_SURROGATE_RANGE } from './utils/non_bmp';
import { type TransOptionsType, CustomOptionsInput } from './custom_options_input';
import { ALTERNATE_TO_SCRIPT_MAP } from './lang_list/script_normalization';
import {
  lang_list_obj,
  script_list_obj,
  LANG_SCRIPT_MAP,
  SCRIPT_LIST,
  LANG_LIST,
  ALL_LANG_SCRIPT_LIST
} from './lang_list';

const IS_DEV_MODE = argv.at(-1) === '--dev';
/** The `lipi_script_data` folder */
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const PACKAGES_DIR = path.resolve(PACKAGE_ROOT, '../packages');
/** Generated output (gitignored), copied from here into each package */
const OUTPUT_DIR = path.resolve(PACKAGE_ROOT, 'output');
const OUT_FOLDER = path.resolve(OUTPUT_DIR, 'script_data');
const TYPING_MAPS_OUT_FOLDER = path.resolve(OUTPUT_DIR, 'typing_maps');
const CUSTOM_OPTIONS_OUT_FOLDER = path.resolve(OUTPUT_DIR, 'custom_options.json');

const LIST_KIND_BY_TYPE: Record<'anya' | 'vyanjana' | 'mAtrA' | 'svara', ListKind> = {
  anya: 1,
  vyanjana: 2,
  mAtrA: 3,
  svara: 4
};

type WorkingListItem =
  | { krama_ref: number[]; type: 'anya' | 'vyanjana' | 'mAtrA' }
  | { krama_ref: number[]; mAtrA_krama_ref: number[]; type: 'svara' };

type WorkingTextToKramaItem = [
  text: string,
  value: { next?: string[]; krama?: number[]; fallback_list_ref?: number | null }
];

type WorkingTypingTextToKramaItem = [
  text: string,
  value: {
    next?: string[];
    krama?: number[];
    fallback_list_ref?: number | null;
    custom_back_ref?: number | null;
  }
];

type WorkingScriptData = {
  script_name: InputScriptInfoType['script_name'];
  script_id: number;
  krama_text_arr: [text: string, list_ref: number | null][];
  text_to_krama_map: WorkingTextToKramaItem[];
  typing_text_to_krama_map: WorkingTypingTextToKramaItem[];
  custom_script_chars_arr: [
    specific_text: string,
    list_ref: number | null,
    typing_map_back_ref: number | null
  ][];
  list: WorkingListItem[];
} & (
  | {
      script_type: 'brahmic';
      halant: string;
      nuqta?: string | null;
      schwa_property: boolean;
    }
  | {
      script_type: 'other';
      schwa_character: string;
    }
);

function compactKrama(krama: number[] | undefined): number | number[] | null {
  if (!krama || krama.length === 0) return null;
  return krama.length === 1 ? krama[0] : krama;
}

function compactNext(next: string[] | undefined): string | null {
  if (!next || next.length === 0) return null;
  for (const ch of next) {
    if ([...ch].length !== 1) {
      throw new Error(`Expected single-codepoint next entry, got: ${JSON.stringify(ch)}`);
    }
  }
  return next.join('');
}

function compactFallbackKind(
  fallback_list_ref: number | null | undefined,
  list: WorkingListItem[]
): ListKind | null {
  if (fallback_list_ref == null) return null;
  const item = list[fallback_list_ref];
  if (!item) throw new Error(`Invalid fallback_list_ref: ${fallback_list_ref}`);
  if (item.type === 'svara') {
    throw new Error(
      `Compact schema does not support svara fallback_list_ref (${fallback_list_ref}); add linked matra encoding`
    );
  }
  return LIST_KIND_BY_TYPE[item.type];
}

function compactTextToKramaEntry([text, value]: WorkingTextToKramaItem, list: WorkingListItem[]) {
  const row: TextToKramaMapEntry = [
    text,
    compactKrama(value.krama),
    compactNext(value.next),
    compactFallbackKind(value.fallback_list_ref, list)
  ];
  while (row.length > 1 && row[row.length - 1] == null) row.pop();
  return row;
}

function compactTypingTextToKramaEntry(
  [text, value]: WorkingTypingTextToKramaItem,
  list: WorkingListItem[]
) {
  const row: TypingTextToKramaMapEntry = [
    text,
    compactKrama(value.krama),
    compactNext(value.next),
    compactFallbackKind(value.fallback_list_ref, list),
    value.custom_back_ref ?? null
  ];
  while (row.length > 1 && row[row.length - 1] == null) row.pop();
  return row;
}

function compactWorkingScriptData(working: WorkingScriptData): {
  scriptData: OutputScriptData;
  typingMap: TypingMapData;
} {
  const krama_text_arr: KramaTextEntry[] = working.krama_text_arr.map(([text, list_ref]) => {
    if (list_ref == null) return text;
    const item = working.list[list_ref];
    if (!item) return text;
    const kind = LIST_KIND_BY_TYPE[item.type];
    if (item.type === 'svara' && item.mAtrA_krama_ref.length > 0) {
      return [text, 4, item.mAtrA_krama_ref[0]];
    }
    return [text, kind];
  });

  const text_to_krama_map: TextToKramaMapEntry[] = working.text_to_krama_map.map((entry) =>
    compactTextToKramaEntry(entry, working.list)
  );
  const typingMap: TypingMapData = working.typing_text_to_krama_map.map((entry) =>
    compactTypingTextToKramaEntry(entry, working.list)
  );
  const custom_script_chars_arr: CustomScriptCharEntry[] = working.custom_script_chars_arr.map(
    ([text, list_ref, back_ref]) => {
      if (list_ref == null) return [text, back_ref];
      const item = working.list[list_ref];
      if (!item) return [text, back_ref];
      if (item.type === 'svara') {
        throw new Error(
          `Compact schema does not support svara custom_script_chars entry (${JSON.stringify(text)}); add linked matra encoding`
        );
      }
      return [text, back_ref, LIST_KIND_BY_TYPE[item.type]];
    }
  );

  const common = {
    script_name: working.script_name,
    script_id: working.script_id,
    krama_text_arr,
    text_to_krama_map,
    custom_script_chars_arr
  };

  const scriptData: OutputScriptData =
    working.script_type === 'brahmic'
      ? {
          script_type: 'brahmic',
          ...common,
          halant: working.halant,
          ...(working.nuqta !== undefined ? { nuqta: working.nuqta } : {}),
          schwa_property: working.schwa_property
        }
      : {
          script_type: 'other',
          ...common,
          schwa_character: working.schwa_character
        };

  return { scriptData, typingMap };
}

function formatJsonOutput(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/\\\\u([0-9a-fA-F]{4})/g, '\\u$1');
}

async function make_script_data() {
  // reset output folder
  if (fs.existsSync(OUTPUT_DIR)) fs.rmSync(OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(OUT_FOLDER, { recursive: true });
  fs.mkdirSync(TYPING_MAPS_OUT_FOLDER, { recursive: true });

  // Load all script data files from input_data directory
  const inputDataDir = path.resolve(PACKAGE_ROOT, 'src/input_data');
  const files = fs
    .readdirSync(inputDataDir)
    .filter((file) => file.endsWith('.ts') && !file.startsWith('_'));
  const input_by_script = new Map<string, InputScriptInfoType>();
  for (const file of files) {
    const filePath = path.resolve(inputDataDir, file);
    const module = await import(filePath);
    input_by_script.set(module.default.script_name, module.default);
  }
  // precalculating normal output data as will be needed for typing data of other scripts
  const NormalInputData = input_by_script.get('Normal')!;
  const NormalWorkingData = get_out_script_data(NormalInputData);

  // Deduplicate identical typing maps across scripts in deterministic SCRIPT_LIST order
  const typingMapRefByKey = new Map<string, string>();
  const typingMapsByRef = new Map<string, TypingMapData>();

  for (const script_name of SCRIPT_LIST) {
    const input_script_data = input_by_script.get(script_name);
    if (!input_script_data) {
      throw new Error(`Missing input script data for "${script_name}"`);
    }
    const working =
      script_name === 'Normal'
        ? NormalWorkingData
        : get_out_script_data(input_script_data, NormalWorkingData);
    const { scriptData, typingMap } = compactWorkingScriptData(working);
    if (typingMap.length > 0) {
      const key = JSON.stringify(typingMap);
      let ref = typingMapRefByKey.get(key);
      if (ref === undefined) {
        ref = script_name;
        typingMapRefByKey.set(key, ref);
        typingMapsByRef.set(ref, typingMap);
      }
      scriptData.typing_map_ref = ref;
    }
    fs.writeFileSync(path.resolve(OUT_FOLDER, `${script_name}.json`), formatJsonOutput(scriptData));
  }

  for (const [ref, typingMap] of typingMapsByRef) {
    fs.writeFileSync(
      path.resolve(TYPING_MAPS_OUT_FOLDER, `${ref}.json`),
      formatJsonOutput(typingMap)
    );
  }
}

/** Stable sort (new array) by the text at index `0`, using UTF-16 code unit order */
function sortByText<T extends readonly [string, ...unknown[]]>(arr: readonly T[]): T[] {
  return [...arr].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * Krama of an intermediate typing prefix (not a Normal text itself) for an `other` script.
 * Runs of letters are split greedily (longest first) into Normal texts, `aiI` -> `ai` + `I`
 * (for a text listed more than once the first krama index wins, as in `kramaKeyIndex`).
 * Other characters, like the `.` of the standalone mAtrA keys (`.ai`, `.L`), are only part
 * of the key and are left out. Returns `null` if a run of letters cannot be split.
 */
function other_script_typing_prefix_krama(
  text: string,
  normal_krama_text_arr: WorkingScriptData['krama_text_arr']
): number[] | null {
  const krama: number[] = [];
  for (const [letters] of text.matchAll(/[a-zA-Z]+/g)) {
    let start = 0;
    while (start < letters.length) {
      let end = letters.length;
      let found = -1;
      while (end > start) {
        const piece = letters.substring(start, end);
        found = normal_krama_text_arr.findIndex((item) => item[0] === piece);
        if (found !== -1) break;
        end--;
      }
      if (found === -1) return null;
      krama.push(found);
      start = end;
    }
  }
  return krama.length > 0 ? krama : null;
}

function get_out_script_data(
  input_script_data: InputScriptInfoType,
  NormalOutputData?: WorkingScriptData
): WorkingScriptData {
  let res: WorkingScriptData;
  if (input_script_data.script_type === 'brahmic') {
    res = {
      script_type: 'brahmic',
      script_name: input_script_data.script_name,
      script_id: input_script_data.script_id,
      halant: input_script_data.halant,
      nuqta: input_script_data.nuqta ?? undefined,
      schwa_property: input_script_data.schwa_property,
      text_to_krama_map: [],
      list: [],
      krama_text_arr: [],
      typing_text_to_krama_map: [],
      custom_script_chars_arr: []
    };
  } else {
    res = {
      script_type: 'other',
      script_name: input_script_data.script_name,
      script_id: input_script_data.script_id,
      schwa_character: input_script_data.schwa_character,
      text_to_krama_map: [],
      list: [],
      krama_text_arr: [],
      typing_text_to_krama_map: [],
      custom_script_chars_arr: []
    };
  }
  // initialize krama key map as an empty starting array
  res.krama_text_arr = Array.from({ length: KramaKeysArray.length }, () => ['', null]);

  // prefill the text_to_krama_map with the manual_krama_text_map
  // as it has a lower precedence

  function add_to_text_to_krama_map(
    text: string,
    val: number[],
    fallback_list_ref?: number | null,
    add_in: 'text_to_krama_map' | 'typing_text_to_krama_map' = 'text_to_krama_map'
  ) {
    const add_in_map =
      add_in === 'text_to_krama_map' ? res.text_to_krama_map : res.typing_text_to_krama_map;
    // if (input_script_data.script_name === 'Siddham' && text.length === 2) {
    //   console.log(text, text.split(''), val, fallback_list_ref);
    // }
    // step by step create entries for the text mapping
    for (let i = 0; i < text.length; i++) {
      const codePoint = text.codePointAt(i);
      const char = codePoint !== undefined ? String.fromCodePoint(codePoint) : '';
      if (char.length > 1) i++;
      const text_char = text.substring(0, i + 1); // from start to the current index
      const next_codePoint = text.codePointAt(i + 1);
      const next_char =
        next_codePoint !== undefined ? String.fromCodePoint(next_codePoint) : undefined;
      const existing_entry_index = add_in_map.findIndex((item) => item[0] === text_char);
      // if next_char is surroage lead then ignore it
      if (
        next_codePoint !== undefined &&
        next_codePoint >= LEAD_SURROGATE_RANGE[0] &&
        next_codePoint <= LEAD_SURROGATE_RANGE[1]
      ) {
        i++;
        continue;
      }
      if (existing_entry_index !== -1) {
        const current_next = add_in_map[existing_entry_index][1].next;
        if (next_char)
          add_in_map[existing_entry_index][1].next =
            current_next !== null && current_next !== undefined
              ? current_next.indexOf(next_char) === -1
                ? // if the next char is not in the current next, then add it to the current next
                  // else ignore it
                  [...current_next, next_char]
                : current_next
              : [next_char];
        // mapping the krama index
        if (i === text.length - 1) {
          if (
            !(
              (add_in_map[existing_entry_index][1].krama?.length ?? 0) >= 1 &&
              !(add_in_map[existing_entry_index][1].krama ?? []).some((v) => v === -1) &&
              val.some((v) => v === -1)
              // custom fix to prevent resetting of C to -1 (in Normal) when a valid link exists for C
            )
          ) {
            add_in_map[existing_entry_index][1].krama = val;
          }
          if (
            fallback_list_ref !== undefined &&
            fallback_list_ref !== null &&
            add_in === 'text_to_krama_map'
          )
            add_in_map[existing_entry_index][1].fallback_list_ref = fallback_list_ref;
        }
        continue;
      }
      const new_addition: WorkingTextToKramaItem = [text_char, {}];
      if (next_char) new_addition[1].next = [next_char];
      if (add_in === 'typing_text_to_krama_map' && i !== text.length - 1) {
        const krama_key_index = NormalOutputData?.krama_text_arr.findIndex(
          (item) => item[0] === text_char
        );
        // In `other` scripts the a-mAtrA, which the per character fallback below resolves
        // unknown characters to, has a visible text (`a` in Romanized): `aiI` was typed as
        // `aaa`, `.L` as `aḷ`. (In brahmic scripts it is empty and the typing relies on it.)
        const other_script_krama =
          res.script_type === 'other' &&
          NormalOutputData !== undefined &&
          (krama_key_index === undefined || krama_key_index === -1)
            ? other_script_typing_prefix_krama(text_char, NormalOutputData.krama_text_arr)
            : null;
        if (
          krama_key_index !== undefined &&
          krama_key_index !== null &&
          krama_key_index !== null &&
          krama_key_index !== -1
        )
          new_addition[1].krama = [krama_key_index];
        else if (other_script_krama !== null) new_addition[1].krama = other_script_krama;
        else {
          // calculate index for individual characters
          const krama_key_index_list = text_char.split('').map((char) => {
            // A char that is neither a krama key nor a label (eg `.` or `a` in `.a`) resolves
            // to `undefined`. The earlier binary search treated `undefined` as equal to every
            // key and so landed on the smallest one, `''` (a-mAtrA, empty output). Kept as is
            // so that the generated typing data does not change.
            const resolved = resolveKramaKeysExtendedType(char as KramaKeysExtendedType) as
              | KramaKeysType
              | undefined;
            return kramaKeyIndex(resolved ?? '');
          });
          new_addition[1].krama = krama_key_index_list;
        }
      }
      add_in_map.push(new_addition);
      // mapping the krama index
      if (i === text.length - 1) {
        add_in_map[add_in_map.length - 1][1].krama = val;
        if (
          fallback_list_ref !== undefined &&
          fallback_list_ref !== null &&
          add_in === 'text_to_krama_map'
        )
          add_in_map[add_in_map.length - 1][1].fallback_list_ref = fallback_list_ref;
      }
    }
  }
  // Part 1: Prefill the krama_text_map using the manual_krama_text_map
  for (const krama_key in input_script_data.manual_krama_text_map ?? {}) {
    const value = input_script_data.manual_krama_text_map![krama_key as KramaKeysType];
    const krama_key_index = kramaKeyIndex(
      resolveKramaKeysExtendedType(krama_key as KramaKeysExtendedType)
    );
    if (value === undefined || value === null || krama_key_index === -1) continue;
    res.krama_text_arr[krama_key_index] = [value, null];
    // skip if the value is already there (like due to repetition)
    if (res.krama_text_arr.findIndex((item) => item[0] === value) === -1) {
      add_to_text_to_krama_map(value, [krama_key_index]);
    }
  }

  // Scan for multiple same text attributes in the list
  if (input_script_data.list && input_script_data.list.length > 0) {
    const duplicateIndexMap = new Map<string, number[]>();
    input_script_data.list.forEach((item, index) => {
      if (!item.text) return;
      const indexes = duplicateIndexMap.get(item.text) ?? [];
      indexes.push(index);
      duplicateIndexMap.set(item.text, indexes);
    });
    for (const [text, indexes] of duplicateIndexMap.entries()) {
      if (indexes.length > 1) {
        console.warn(
          chalk.yellow(
            `⚠️  Duplicate list entries for script "${input_script_data.script_name}" found at indices [${indexes.join(
              ', '
            )}] with text "${text}"`
          )
        );
      }
    }
  }
  for (const item of input_script_data.list ?? []) {
    // Part 2: Start scanning the list to fill krama_key_map and key_to_krama_map
    // Brahmic Scripts Referencing back Portion
    // only reference back only if svara or vyanjana (even if a fallback type) as else not needed
    const key_to_reference_back_list =
      item.type === 'svara' || item.type === 'vyanjana' ? res.list.length : null;
    if (
      res.script_type === 'brahmic' &&
      key_to_reference_back_list !== null &&
      key_to_reference_back_list !== undefined &&
      item.type !== undefined
    ) {
      const krama_key_list = item.text_krama;
      const krama_key_list_index_list = krama_key_list.map((krama_key) =>
        kramaKeyIndex(resolveKramaKeysExtendedType(krama_key as KramaKeysExtendedType))
      );
      // @ts-expect-error Dev-only `text` field is not in the published schema type
      res.list.push({
        ...(IS_DEV_MODE ? { text: item.text } : {}),
        krama_ref: krama_key_list_index_list,
        type: item.type
      });
      krama_key_list_index_list.forEach((krama_key_index) => {
        // link entries in the krama map to the list
        if (krama_key_index !== -1) {
          res.krama_text_arr[krama_key_index] = [item.text, key_to_reference_back_list];
        }
      });
      if (item.type === 'svara') {
        // handling svara references
        const mAtrA_krama_ref_index_list = item.mAtrA_text_krama.map((mAtrA_text_krama) =>
          kramaKeyIndex(resolveKramaKeysExtendedType(mAtrA_text_krama as KramaKeysExtendedType))
        );
        res.list.push({
          ...(IS_DEV_MODE ? { text: item.mAtrA } : {}),
          krama_ref: mAtrA_krama_ref_index_list,
          type: 'mAtrA'
        });
        if (res.list[key_to_reference_back_list].type === 'svara') {
          res.list[key_to_reference_back_list].mAtrA_krama_ref = mAtrA_krama_ref_index_list;
        }
        mAtrA_krama_ref_index_list.forEach((mAtrA_krama_ref_index) => {
          if (mAtrA_krama_ref_index !== -1) {
            res.krama_text_arr[mAtrA_krama_ref_index] = [item.mAtrA, res.list.length - 1];
          }
        });
      }
    }

    // Part 3: Duplicate Resolution
    // add check duplicate portion
    // if there are multiple key_krama or mAtrA_key_krama references for duplicate
    // which is rare and should not occur but if it does, then it just
    // refers to the first key_krama or mAtrA_key_krama as all of those will be the same
    if (item.duplicates) {
      for (const duplicate_text of item.duplicates) {
        const krama_key_index = kramaKeyIndex(
          resolveKramaKeysExtendedType(item.text_krama[0] as KramaKeysExtendedType)
        );
        if (krama_key_index !== -1) {
          add_to_text_to_krama_map(duplicate_text, [krama_key_index]);
        }
      }
    }
    if (item.halant_duplicates) {
      const krama_key_index = kramaKeyIndex(
        resolveKramaKeysExtendedType(item.text_krama[0] as KramaKeysExtendedType)
      );
      const halant_index = kramaLabelIndex('halant');
      if (krama_key_index !== -1 && halant_index !== -1) {
        const halant_text = res.script_type === 'brahmic' ? res.halant : '';
        for (const halant_duplicate_text of item.halant_duplicates) {
          add_to_text_to_krama_map(halant_duplicate_text, [krama_key_index, halant_index]);
          // a halant written after it is part of it, not a second one (ൻ്റ is the usual way to
          // write ന്റ)
          if (halant_text)
            add_to_text_to_krama_map(halant_duplicate_text + halant_text, [
              krama_key_index,
              halant_index
            ]);
        }
      }
    }
    if (item.type === 'svara' && item.mAtrA_duplicates) {
      for (const mAtrA_duplicate_text of item.mAtrA_duplicates) {
        const krama_key_index = kramaKeyIndex(
          resolveKramaKeysExtendedType(item.mAtrA_text_krama[0] as KramaKeysExtendedType)
        );
        if (krama_key_index !== -1) {
          add_to_text_to_krama_map(mAtrA_duplicate_text, [krama_key_index]);
        }
      }
    }

    // Part 4: Fallback Resolution
    // add fallback portion
    if (item.fallback && item.text_krama.length === 0) {
      const fallback_key_kram_index_list = item.fallback.map((fallback_key) =>
        kramaKeyIndex(resolveKramaKeysExtendedType(fallback_key as KramaKeysExtendedType))
      );
      add_to_text_to_krama_map(item.text, fallback_key_kram_index_list, key_to_reference_back_list);
    }
  }

  // Scan the krama_text_map for keys which are two characters+
  for (let i = 0; i < res.krama_text_arr.length; i++) {
    const text_krama_item = res.krama_text_arr[i];
    const text = text_krama_item[0];
    // search for the list item using the text key
    const list_item = input_script_data.list?.find(
      (item) => item.text === text || (item.type === 'svara' && item.mAtrA === text)
    );
    if (
      text.length > 1 &&
      // if the list item exists and prevent_auto_matching is not true, then skip
      !(list_item?.prevent_auto_matching === true)
      // expression reduced using boolean algebra
    ) {
      // interate from start to before the final chactacter of the text
      for (let j = 0; j < text.length - 1; j++) {
        const text_char = text.substring(0, j + 1);
        const krama_key_references = (() => {
          const arr: number[] = [];
          for (const char_code_point of text_char) {
            // accessing non-bmp chars via this method does not resolve into surrogate pairs
            arr.push(res.krama_text_arr.findIndex((item) => item[0] === char_code_point));
          }
          return arr;
        })();
        // if the not text_char is not present then add

        // check if the character has a single krama reference, then it means we dont have to assign krama reference for all individual characters
        // like in Romanized : for r̥ is to R but when RR is messes up r̥
        const existsing_text_map_item = res.text_to_krama_map.find((item) => item[0] === text_char);
        if (
          existsing_text_map_item &&
          existsing_text_map_item[1].krama &&
          existsing_text_map_item[1].krama.length === 1 &&
          krama_key_references.length > 1
        ) {
          continue;
        }
        add_to_text_to_krama_map(text_char, krama_key_references);
      }
      const existsing_text_map_item = res.text_to_krama_map.find((item) => item[0] === text);
      // final character addition
      if (!existsing_text_map_item) add_to_text_to_krama_map(text, [i]);
    }
  }

  // A prefix (of two or more code points) of a longer text that is not read by itself: the
  // matcher does not back out of it, so it needs a krama of its own. In `other` scripts it is read
  // as the texts it is made of (longest first), with a halant between two consonants as one match
  // is not split by the runtimes: ITRANS AU (of AUM) आऊ, dn (of dny) द्न, LL (of LLi) ळ्ळ (was ळळ).
  // A prefix with a part that is not read (ITRANS R^ of R^i) is left as it is. Normal and Romanized
  // have their own handling of these (`c`, Romanized `sh` below) and are kept as they are.
  if (
    res.script_type === 'other' &&
    !['Normal', 'Romanized'].includes(input_script_data.script_name)
  ) {
    const halant_index = kramaLabelIndex('halant');
    const is_vyanjana = (krama_index: number) => {
      const key = KramaKeysArray[krama_index];
      const cp = key?.codePointAt(0) ?? -1;
      return (
        key?.length === 1 &&
        ((cp >= 0x915 && cp <= 0x939) ||
          (cp >= 0x958 && cp <= 0x95f) ||
          (cp >= 0x979 && cp <= 0x97f))
      );
    };
    const krama_texts = new Set(res.krama_text_arr.map(([text]) => text).filter((text) => text));
    const is_prefix_to_resolve = ([text, value]: WorkingTextToKramaItem) => {
      const krama = value.krama;
      return (
        [...text].length >= 2 &&
        !krama_texts.has(text) &&
        (value.next?.length ?? 0) > 0 &&
        (!krama?.length ||
          krama.includes(-1) ||
          krama.some((k, i) => i > 0 && is_vyanjana(krama[i - 1]) && is_vyanjana(k)))
      );
    };
    /** text -> its krama, the texts that are read (the first krama index wins) */
    const readable = new Map<string, number[]>();
    for (let i = 0; i < res.krama_text_arr.length; i++) {
      const text = res.krama_text_arr[i][0];
      if (text && !readable.has(text)) readable.set(text, [i]);
    }
    for (const entry of res.text_to_krama_map) {
      const [text, { krama }] = entry;
      if (
        krama?.length &&
        !krama.includes(-1) &&
        !readable.has(text) &&
        !is_prefix_to_resolve(entry)
      )
        readable.set(text, krama);
    }
    for (const entry of res.text_to_krama_map) {
      if (!is_prefix_to_resolve(entry)) continue;
      const code_points = [...entry[0]];
      const krama: number[] = [];
      let start = 0;
      while (start < code_points.length) {
        let end = code_points.length;
        let piece_krama: number[] | undefined;
        for (; end > start; end--) {
          piece_krama = readable.get(code_points.slice(start, end).join(''));
          if (piece_krama) break;
        }
        if (!piece_krama) break;
        if (krama.length && is_vyanjana(krama.at(-1)!) && is_vyanjana(piece_krama[0]))
          krama.push(halant_index);
        krama.push(...piece_krama);
        start = end;
      }
      if (start !== code_points.length) continue;
      entry[1].krama = krama;
      // its shorter prefixes need their krama in the entry too (not only in krama_text_arr):
      // ITRANS A of AU had none, kAU was read as का
      for (let j = 1; j < code_points.length; j++) {
        const prefix = code_points.slice(0, j).join('');
        const prefix_entry = res.text_to_krama_map.find(([text]) => text === prefix);
        const prefix_krama = readable.get(prefix);
        if (prefix_entry && !prefix_entry[1].krama?.length && prefix_krama)
          prefix_entry[1].krama = [...prefix_krama];
      }
    }
  }

  // Canonically equivalent forms (Unicode NFD / NFC) of a text are read like it. A keyboard or
  // font may store a two-part vowel sign as its parts (Malayalam ൊ as െ + ാ, Tamil ஔ as ஒ + ௗ),
  // NFC keeps some letters decomposed (Gurumukhi ਸ਼ as ਸ + ਼, it is excluded from composition)
  // and NFD splits every Romanized letter with a diacritic (ā as a + U+0304). Only read: the
  // output keeps the script's own form, and a text that already has a mapping keeps it.
  {
    /** text -> its krama entry, the texts that are read */
    const readable = new Map<string, { krama: number[]; fallback_list_ref?: number | null }>();
    for (let i = 0; i < res.krama_text_arr.length; i++) {
      const text = res.krama_text_arr[i][0];
      // the first index wins, like in the runtimes
      if (text && !readable.has(text)) readable.set(text, { krama: [i] });
    }
    for (const [text, value] of res.text_to_krama_map) {
      if (!value.krama?.length || value.krama.includes(-1)) continue;
      readable.set(text, { krama: value.krama, fallback_list_ref: value.fallback_list_ref });
    }
    const variants = new Map<string, { krama: number[]; fallback_list_ref?: number | null }>();
    const add_variant = (
      variant: string,
      value: { krama: number[]; fallback_list_ref?: number | null }
    ) => {
      if (!readable.has(variant) && !variants.has(variant)) variants.set(variant, value);
    };
    // the capital forms (`case_insensitive`), they also get their NFD / NFC forms
    const case_insensitive =
      input_script_data.script_type === 'other' && input_script_data.case_insensitive === true;
    for (const [text, value] of readable) {
      const case_forms = [text];
      if (case_insensitive) {
        const [first, ...rest] = [...text];
        case_forms.push(first.toUpperCase() + rest.join(''), text.toUpperCase());
      }
      for (const case_form of case_forms) {
        if (case_form !== text) add_variant(case_form, value);
        for (const form of ['NFD', 'NFC'] as const) {
          const variant = case_form.normalize(form);
          if (variant !== text) add_variant(variant, value);
        }
      }
    }
    for (const [variant, value] of variants) {
      // The matcher does not back out of a longer prefix, a prefix (of two or more code points)
      // that is not read by itself would be emitted as it is. So a variant is only added when
      // each of its prefixes is read: the NFD of Romanized āūṁ (ॐ) would need a◌̄u and a◌̄u◌̄m,
      // it is read letter by letter as आऊं.
      const code_points = [...variant];
      let prefixes_read = true;
      for (let j = 2; j < code_points.length; j++) {
        const prefix = code_points.slice(0, j).join('');
        if (!readable.has(prefix) && !variants.has(prefix)) {
          prefixes_read = false;
          break;
        }
      }
      if (prefixes_read)
        add_to_text_to_krama_map(variant, [...value.krama], value.fallback_list_ref);
    }
  }

  /** index of the `anya` list item that entries point at with `fallback_list_ref`
   * (added on first use) */
  let anya_list_ref: number | null = null;
  const get_anya_list_ref = () => {
    if (anya_list_ref === null) {
      res.list.push({ krama_ref: [], type: 'anya' });
      anya_list_ref = res.list.length - 1;
    }
    return anya_list_ref;
  };

  // An intermediate entry (a prefix of a longer text, not a krama text itself) that is a
  // vyanjana + halant, like Gurumukhi `ੜ੍` of `ੜ੍ਹ`. Runtimes take the type of a match from its
  // first krama entry (the vyanjana), so going to an `other` script an inherent vowel was added
  // after it (`ੜ੍` -> `Dza`, `ੜ੍ਕ` -> `r̤aka`). As `anya` the halant ends the vyanjana.
  if (res.script_type === 'brahmic') {
    const halant_index = kramaLabelIndex('halant');
    for (const [text, value] of res.text_to_krama_map) {
      const krama = value.krama;
      if (
        krama === undefined ||
        krama === null ||
        krama.length < 2 ||
        krama.at(-1) !== halant_index ||
        value.fallback_list_ref != null ||
        res.krama_text_arr.some((item) => item[0] === text)
      )
        continue;
      if (res.list[res.krama_text_arr[krama[0]]?.[1] ?? -1]?.type !== 'vyanjana') continue;
      value.fallback_list_ref = get_anya_list_ref();
    }
  }

  if (input_script_data.script_name !== 'Normal' && NormalOutputData) {
    // typing data genertion

    // Step 1: Extract all the script specific typing data from the input script data
    for (const item of input_script_data.typing_list) {
      if (item.type !== 'custom_script_char') continue;
      // search for a exisitng type reference in the text_to_krama_map and a list ref (arr[2])
      // arr[1] will be added after the `typing_text_to_krama_map` is sorted
      let current_list_ref_index: number | null = null;
      {
        const text_to_krama_item = res.text_to_krama_map.find((v) => v[0] === item.specific_text);
        if (text_to_krama_item) {
          const krama_key_item = res.krama_text_arr[text_to_krama_item[1].krama?.[0] ?? -1];
          // a dead consonant (vyanjana + halant, eg. Malayalam chillu ൻ) is not a vyanjana in
          // the typing context: it takes no halant and no vowel sign after it
          const is_dead_consonant = text_to_krama_item[1].fallback_list_ref != null;
          if (
            !is_dead_consonant &&
            krama_key_item &&
            krama_key_item[1] &&
            res.list[krama_key_item[1]]?.type === 'vyanjana'
          ) {
            current_list_ref_index = krama_key_item[1];
          }
        }
      }
      res.custom_script_chars_arr.push([item.specific_text, current_list_ref_index, null]);
    }
    // sort the array
    res.custom_script_chars_arr = sortByText(res.custom_script_chars_arr);

    /** Points the typing entry of `text` and of each of its intermediate states (prefixes)
     * at an `anya` list item, if it would otherwise resolve to a `mAtrA`
     * (runtimes take the type from `fallback_list_ref`, else from the first krama entry).
     * eg. `.LR` (ॢ) and its intermediate `.L` (`['', ळ]`, starts with the empty a-mAtrA) */
    const mark_typing_entries_as_anya = (text: string) => {
      if (res.script_type !== 'brahmic') return;
      for (let end = 1; end <= text.length; end++) {
        const prefix = text.substring(0, end);
        const entry: WorkingTypingTextToKramaItem | undefined = res.typing_text_to_krama_map.find(
          (v) => v[0] === prefix
        );
        if (!entry) continue; // middle of a surrogate pair
        const value: WorkingTypingTextToKramaItem[1] = entry[1];
        if (value.fallback_list_ref != null || value.custom_back_ref != null) continue;
        const list_ref = res.krama_text_arr[value.krama?.[0] ?? -1]?.[1];
        if (list_ref == null || res.list[list_ref]?.type !== 'mAtrA') continue;
        value.fallback_list_ref = get_anya_list_ref();
      }
    };

    // Step 2: Add all alternative types and reference for custom_script_chars_arr
    res.typing_text_to_krama_map = deepCopy(NormalOutputData.text_to_krama_map);
    for (const item of input_script_data.typing_list) {
      if (item.type === 'duplicates') {
        const ref_krama_key_index = kramaLabelIndex(item.ref_krama_key);
        for (const duplicate_text of item.duplicates) {
          add_to_text_to_krama_map(
            duplicate_text,
            [ref_krama_key_index],
            undefined,
            'typing_text_to_krama_map'
          );
          if (item.treat_as_anya) mark_typing_entries_as_anya(duplicate_text);
        }
      } else if (item.type === 'krama_sequence') {
        add_to_text_to_krama_map(
          item.text,
          item.krama_keys.map((key) => kramaLabelIndex(key)),
          undefined,
          'typing_text_to_krama_map'
        );
      } else if (item.type === 'custom_script_char') {
        const custom_script_char_index = res.custom_script_chars_arr.findIndex(
          (v) => v[0] === item.specific_text
        );
        add_to_text_to_krama_map(
          item.custom_normal_key,
          [custom_script_char_index],
          undefined,
          'typing_text_to_krama_map'
        );
        delete res.typing_text_to_krama_map[res.typing_text_to_krama_map.length - 1][1].krama;
        res.typing_text_to_krama_map[res.typing_text_to_krama_map.length - 1][1].custom_back_ref =
          custom_script_char_index;
      }
    }
    // sort the array
    res.typing_text_to_krama_map = sortByText(res.typing_text_to_krama_map);

    // Step 3: Reference back the custom normal key mapping to the typing_text_to_krama_map
    for (let i = 0; i < res.custom_script_chars_arr.length; i++) {
      const item = res.custom_script_chars_arr[i];
      const corresponding_normal_text_index = input_script_data.typing_list.findIndex(
        (v) => v.type === 'custom_script_char' && v.specific_text === item[0]
      );
      const corresponding_normal_text =
        input_script_data.typing_list[corresponding_normal_text_index];
      if (corresponding_normal_text && corresponding_normal_text.type === 'custom_script_char') {
        const normal_text_index = res.typing_text_to_krama_map.findIndex(
          (v) => v[0] === corresponding_normal_text.custom_normal_key
        );
        res.custom_script_chars_arr[i][2] = normal_text_index;
      }
    }
  }

  // Part 5: Optmizing the text_to_krama_map

  // Scan for cases where the key exists in krama_text_map but it is not mapped in index
  // This will speed up things in the production as it does not has to scan again in the krama_text_map list
  for (const text_krama_item of res.text_to_krama_map) {
    const text = text_krama_item[0];
    const text_krama_ref = text_krama_item[1].krama;
    const text_index = kramaKeyIndex(text);
    if (
      (text === 'c' &&
        ['Normal', 'Romanized'].includes(input_script_data.script_name) &&
        text_index === -1) ||
      // ^ custom condition for duplicate ch (c intermediate state handled)
      (text_index !== -1 &&
        (text_krama_ref === null || text_krama_ref === undefined || text_krama_ref.length === 0))
    ) {
      text_krama_item[1].krama = [text_index];
    }
  }
  // Romanized `sh` is only a prefix (of `shh` -> ṣ), not a character. The matcher does not
  // backtrack to `s` + `h`, so without a krama `sha` was emitted raw as `shअ`. The halant is
  // part of the krama as the context logic does not add one inside a single match.
  if (input_script_data.script_name === 'Romanized') {
    const sh_item = res.text_to_krama_map.find((item) => item[0] === 'sh');
    if (sh_item && !sh_item[1].krama?.length)
      sh_item[1].krama = [kramaKeyIndex('स'), kramaKeyIndex('्'), kramaKeyIndex('ह')];
  }
  // Scan for cases where the text key is of single character with a len(krama) >= 1 and there is no next in it
  // then we can safely remove it as it directly looked up in the krama array
  // also check if it actaully exists in the krama array (to not disrupt duplicates and mAtrA duplicates)
  // and that the direct lookup (first index wins) gives the same krama: Odia ଯ is the yz key but
  // is read as y (a duplicate of ୟ), it was removed and so read as yz
  const index_to_remove: number[] = [];
  for (let i = 0; i < res.text_to_krama_map.length; i++) {
    const text_krama_item = res.text_to_krama_map[i];
    const text = text_krama_item[0];
    const codePoint = text.codePointAt(0);
    const text_krama_ref = text_krama_item[1].krama;
    const text_krama_arr_index = res.krama_text_arr.findIndex((item) => item[0] === text);
    if (
      // check if its a lead surrogate (as should not be there independently)
      (codePoint !== undefined &&
        codePoint >= LEAD_SURROGATE_RANGE[0] &&
        codePoint <= LEAD_SURROGATE_RANGE[1]) ||
      (text_krama_arr_index !== -1 &&
        (text.length === 1 ||
          (text.length === 2 && codePoint !== undefined && codePoint > BMP_CODE_LAST_INDEX)) &&
        text_krama_ref !== null &&
        text_krama_ref !== undefined &&
        text_krama_ref.length === 1 &&
        text_krama_ref[0] === text_krama_arr_index &&
        (text_krama_item[1].next === null ||
          text_krama_item[1].next === undefined ||
          text_krama_item[1].next.length === 0))
    ) {
      index_to_remove.push(i);
    }
  }
  res.text_to_krama_map = res.text_to_krama_map.filter((_, i) => !index_to_remove.includes(i));

  // Scan for duplicate keys in the text_to_krama_arr and warn
  if (res.text_to_krama_map.length > 0) {
    const textToKramaDuplicateMap = new Map<string, number[]>();
    res.text_to_krama_map.forEach((item, index) => {
      const [text_key] = item;
      const indexes = textToKramaDuplicateMap.get(text_key) ?? [];
      indexes.push(index);
      textToKramaDuplicateMap.set(text_key, indexes);
    });
    for (const [text_key, indexes] of textToKramaDuplicateMap.entries()) {
      if (indexes.length > 1) {
        console.warn(
          chalk.yellow(
            `⚠️  Dup key "${text_key}" in "${input_script_data.script_name}" at [${indexes.join(', ')}]`
          )
        );
      }
    }
  }

  // Scan for krama keys which did not get mapped to any text and warn
  // nuqta is optional and skipped when not present in the target script
  // a-mAtrA and a1-mAtrA are not expected to be mapped in brahmic scripts
  // halant and saMkShepachihna are not expected to be mapped in `other` scripts (Normal, the
  // romanization schemes)
  {
    const ignored_krama_labels: string[] = [
      'nuqta',
      ...(res.script_type === 'brahmic' ? ['a-mAtrA', 'a1-mAtrA'] : ['halant', 'saMkShepachihna'])
    ];
    const unmapped_krama_keys = res.krama_text_arr
      .map((item, i) => (item[0] === '' ? KramaLabelsArray[i] : null))
      .filter((v) => v !== null && !ignored_krama_labels.includes(v));
    if (unmapped_krama_keys.length > 0) {
      console.warn(
        chalk.yellow(
          `⚠️  ${unmapped_krama_keys.length} unmapped krama keys in "${input_script_data.script_name}": [${unmapped_krama_keys.join(', ')}]`
        )
      );
    }
  }

  // In Dev mode add the original krama key at the third index for easy comparision and verification
  // and also add unicode escaped strings for better debugging (hopefully)
  if (IS_DEV_MODE) {
    for (let i = 0; i < res.text_to_krama_map.length; i++) {
      // @ts-expect-error Dev-only `uni` field for debuggin
      res.text_to_krama_map[i][1].uni = toUnicodeEscapes(res.text_to_krama_map[i][0]);
    }
    for (let i = 0; i < res.list.length; i++) {
      // @ts-expect-error Dev-only `text_uni` field for debugging
      res.list[i].text_uni = toUnicodeEscapes(res.list[i].text);
    }
    for (let i = 0; i < KramaKeysArray.length; i++) {
      res.krama_text_arr[i].push(KramaKeysArray[i]);
      res.krama_text_arr[i].push(toUnicodeEscapes(res.krama_text_arr[i][0]));
      res.krama_text_arr[i].push(i);
    }
  }

  res.text_to_krama_map = sortByText(res.text_to_krama_map);

  // Scan for -1 values in text_to_krama_map krama field
  for (let i = 0; i < res.text_to_krama_map.length; i++) {
    const text_krama_item = res.text_to_krama_map[i];
    const text = text_krama_item[0];
    const krama_arr = text_krama_item[1].krama;
    if (krama_arr) {
      const minus_1_count = krama_arr.filter((krama_index) => krama_index === -1).length;
      if (minus_1_count > 1) {
        console.warn(
          chalk.yellow(
            `⚠️  Invalid krama index (-1) found in "${input_script_data.script_name}" at text_to_krama_map[${i}] for text "${text}"`
          )
        );
      }
      // console.warn(
      //   chalk.yellow(
      //     `⚠️  Invalid krama index (-1) found in "${input_script_data.script_name}" at text_to_krama_map[${i}] for text "${text}"`
      //   )
      // );
      // ^ Now we dont have to add the warning as the new expected behaviour is add the text directly if -1
    }
  }
  return res;
}

async function make_custom_option_json() {
  const output: TransOptionsType = {};
  for (const [key, value] of Object.entries(CustomOptionsInput)) {
    const rules: TransOptionsType[keyof TransOptionsType]['rules'] = [];
    for (const rule of value.rules) {
      const indexes = (keys: readonly KramaKeysExtendedType[]) =>
        keys.map((key) => kramaKeyIndex(resolveKramaKeysExtendedType(key)));
      if (rule.type === 'replace_prev_krama_keys') {
        rules.push({
          type: rule.type,
          prev: indexes(rule.prev),
          following: indexes(rule.following),
          replace_with: indexes(rule.replace_with)
        });
      } else {
        rules.push({
          type: rule.type,
          to_replace: indexes(rule.to_replace),
          replace_text: rule.replace_text,
          replace_with: rule.replace_text
            ? []
            : rule.replace_with.flatMap((key) => (key ? indexes([key]) : -1)) // -1: blank space
        });
      }
    }
    output[key as keyof TransOptionsType] = {
      ...value,
      rules: rules
    };
  }

  const jsonOutput = JSON.stringify(output, null, 2);
  fs.writeFileSync(CUSTOM_OPTIONS_OUT_FOLDER, jsonOutput);
}

function load_typing_maps(): Record<string, TypingMapData> {
  const typingMaps: Record<string, TypingMapData> = {};
  for (const file of fs.readdirSync(TYPING_MAPS_OUT_FOLDER).sort()) {
    if (!file.endsWith('.json')) continue;
    const ref = file.slice(0, -'.json'.length);
    typingMaps[ref] = JSON.parse(
      fs.readFileSync(path.resolve(TYPING_MAPS_OUT_FOLDER, file), 'utf-8')
    );
  }
  return typingMaps;
}

/** A single quoted JS string literal of `text` (fewer escapes than `JSON.stringify` for JSON text) */
function js_string_literal(text: string): string {
  const ESCAPES: Record<string, string> = {
    '\\': '\\\\',
    "'": "\\'",
    '\n': '\\n',
    '\r': '\\r',
    '\u2028': '\\u2028',
    '\u2029': '\\u2029'
  };
  return `'${text.replace(/[\\'\n\r\u2028\u2029]/g, (c) => ESCAPES[c])}'`;
}

/** Safe printable ASCII alphabet (86 chars: 0x21..0x7e minus , : / ' " \ ` ~) for 1-byte Brahmic block offsets */
const JS_BRAHMIC_ALPHABET = (() => {
  let out = '';
  for (let c = 33; c <= 126; c++) {
    const ch = String.fromCharCode(c);
    if (!',:\'"\\/`~'.includes(ch)) out += ch;
  }
  return out;
})();

const JS_BRAHMIC_ALPHABET_SET = new Set(JS_BRAHMIC_ALPHABET);

/**
 * Emits the compact script data shared by JS, Rust, and Go:
 * - `packages/js/src/script_data/index.ts` (gitignored, bundled into ESM/CJS/UMD)
 * - `packages/rust/src/generated/script_data.txt` (committed)
 * - `packages/c/src/generated/script_data.h` (committed, its lines as C strings)
 * - `packages/go/lipilekhika/data/script_data.txt` (committed)
 *
 * `script_data.txt` line layout (43 lines total; decoders rely on exact line positions):
 * - Line 0:     `JS_BRAHMIC_ALPHABET` (86 safe ASCII chars)
 * - Line 1:     top 86 Brahmic block offsets (1-byte encoded as `alphabet[i]`)
 * - Line 2:     remaining Brahmic block offsets (2-byte encoded as `~` + `alphabet[i]`)
 * - Lines 3..:  one line per script in `script_list_obj` order (`flags baseHex tmIdx kramaStr mapStr`)
 * - Next 7:     one line per shared typing map in sorted name order (`parentIdx deltaMapStr customStr`)
 * - Remaining:  one line per custom option in `CustomOptionsInput` order (`from to rules`)
 *
 * Note: script/language lists, aliases, and Rust/Go enums are NOT in `script_data.txt`; they are
 * generated as source code (`scripts.rs`, `custom_options.rs`, `script_list_gen.go`, and TS imports
 * from `@lipilekhika/script-data/lang_list`).
 *
 * Compression techniques (all verified by assertions below, decoded lazily per script):
 * - Derived metadata (`krama_kinds`, `krama_matra_idx`, `halant`, `nuqta`, `schwa_character`,
 *   `script_id`) is omitted completely (zero bytes stored).
 * - Brahmic chars in each script's dominant 128-cp block use 1-byte / 2-byte ASCII offsets,
 *   turning 3/4-byte UTF-8 into 1 byte and aligning ISCII blocks for gzip/brotli.
 * - Trie `next` edges, multi-char krama entries, and reconstructable ancestor prefixes are omitted
 *   from `mapStr` and rebuilt on decode.
 * - `custom_script_chars_arr` is attached to its shared typing map, and the 7 typing maps are
 *   delta-encoded against their best subset parent.
 */
function write_js_script_data() {
  const js_src = path.resolve(PACKAGES_DIR, 'js/src');
  const js_script_data = path.resolve(js_src, 'script_data');

  const scripts: OutputScriptData[] = SCRIPT_LIST.map((script) =>
    JSON.parse(fs.readFileSync(path.resolve(OUT_FOLDER, `${script}.json`), 'utf-8'))
  );
  const typingMaps = load_typing_maps();

  // 1. Validate all structural invariants relied on by the compact JS decoder
  const customByTM: Record<string, CustomScriptCharEntry[]> = {};
  const scriptBase: Record<string, number> = {};
  const offsetFreq = new Map<number, number>();

  for (const s of scripts) {
    const isBrahmic = s.script_type === 'brahmic';
    const kramaTexts = s.krama_text_arr.map((e) => (typeof e === 'string' ? e : e[0]));
    if (kramaTexts.length !== KramaKeysArray.length) {
      throw new Error(
        `Unexpected krama_text_arr length for ${s.script_name}: ${kramaTexts.length}`
      );
    }
    for (let i = 0; i < s.krama_text_arr.length; i++) {
      const e = s.krama_text_arr[i];
      const text = kramaTexts[i];
      if (/[, ]/.test(text)) {
        throw new Error(`Forbidden delimiter in krama text for ${s.script_name}[${i}]: ${text}`);
      }
      const kind = typeof e === 'string' ? 0 : e[1];
      const matra = typeof e === 'string' ? -1 : (e[2] ?? -1);
      let expKind = 0;
      if (isBrahmic) {
        if (i >= 1 && i <= 44) expKind = i % 2 === 1 ? 4 : 3;
        else if (i >= 52 && i <= 100) expKind = 2;
      }
      if (kind !== expKind) {
        throw new Error(
          `krama kind invariant failed for ${s.script_name}[${i}]: expected ${expKind}, got ${kind}`
        );
      }
      if (expKind === 4) {
        const expMatra = i >= 3 && text === kramaTexts[i - 2] ? i - 1 : i + 1;
        if (matra !== expMatra) {
          throw new Error(
            `krama matra_idx invariant failed for ${s.script_name}[${i}]: expected ${expMatra}, got ${matra}`
          );
        }
      }
    }
    if (isBrahmic) {
      if (s.halant !== kramaTexts[49]) {
        throw new Error(`halant invariant failed for ${s.script_name}`);
      }
      if ((s.nuqta ?? null) !== (kramaTexts[50] || null)) {
        throw new Error(`nuqta invariant failed for ${s.script_name}`);
      }
    } else if (s.schwa_character !== kramaTexts[1]) {
      throw new Error(`schwa_character invariant failed for ${s.script_name}`);
    }

    // Verify custom_script_chars_arr is 1:1 with typing_map_ref (and empty for Normal)
    if (s.typing_map_ref) {
      const prev = customByTM[s.typing_map_ref];
      if (prev) {
        if (JSON.stringify(prev) !== JSON.stringify(s.custom_script_chars_arr)) {
          throw new Error(
            `custom_script_chars_arr differs for shared typing_map_ref "${s.typing_map_ref}" (${s.script_name})`
          );
        }
      } else {
        customByTM[s.typing_map_ref] = s.custom_script_chars_arr;
      }
    } else if (s.custom_script_chars_arr.length > 0) {
      throw new Error(
        `Script "${s.script_name}" has custom_script_chars_arr without typing_map_ref`
      );
    }
    for (const c of s.custom_script_chars_arr) {
      if (/[, :]/.test(c[0])) {
        throw new Error(`Forbidden delimiter in custom char for ${s.script_name}: ${c[0]}`);
      }
    }

    // Verify `next` is 100% derivable from keys and keys are strictly sorted (for exact index order on decode)
    assertNextDerivable(s.script_name, s.text_to_krama_map);
    for (let i = 0; i < s.text_to_krama_map.length; i++) {
      const key = s.text_to_krama_map[i][0];
      if (/[, :]/.test(key)) {
        throw new Error(`Forbidden delimiter in map key for ${s.script_name}: ${key}`);
      }
      if (i > 0 && !(s.text_to_krama_map[i - 1][0] < key)) {
        throw new Error(`text_to_krama_map for "${s.script_name}" is not strictly sorted at ${i}`);
      }
    }

    // Compute dominant 128-cp Unicode block for Brahmic scripts
    if (isBrahmic) {
      const counts = new Map<number, number>();
      const allTexts = [...kramaTexts, ...s.text_to_krama_map.map((e) => e[0])];
      for (const t of allTexts) {
        for (const ch of t) {
          const cp = ch.codePointAt(0)!;
          if (cp >= 0x900) {
            const blk = cp & ~0x7f;
            counts.set(blk, (counts.get(blk) ?? 0) + 1);
          }
        }
      }
      let bestBlk = 0;
      let bestCnt = 0;
      for (const [blk, cnt] of counts) {
        if (cnt > bestCnt || (cnt === bestCnt && blk < bestBlk)) {
          bestBlk = blk;
          bestCnt = cnt;
        }
      }
      scriptBase[s.script_name] = bestBlk;
      for (const t of allTexts) {
        for (const ch of t) {
          const cp = ch.codePointAt(0)!;
          if ((cp & ~0x7f) === bestBlk) {
            const off = cp - bestBlk;
            offsetFreq.set(off, (offsetFreq.get(off) ?? 0) + 1);
          }
        }
      }
    }
  }

  for (const [ref, entries] of Object.entries(typingMaps)) {
    assertNextDerivable(`typing_map:${ref}`, entries);
    for (let i = 0; i < entries.length; i++) {
      if (/[, :]/.test(entries[i][0])) {
        throw new Error(`Forbidden delimiter in typing map key for ${ref}: ${entries[i][0]}`);
      }
      if (i > 0 && !(entries[i - 1][0] < entries[i][0])) {
        throw new Error(`Typing map "${ref}" is not strictly sorted at index ${i}`);
      }
    }
  }

  // 2. Build the shared 1-byte (top 86) and 2-byte `~X` (remaining) Brahmic block-offset tables.
  // Pick the 86 most frequent offsets across all scripts, then re-sort each bucket ascending for
  // deterministic output and stable ASCII symbol assignment.
  const sortedByFreq = [...offsetFreq.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([off]) => off);
  const topOffsets = sortedByFreq.slice(0, JS_BRAHMIC_ALPHABET.length).sort((a, b) => a - b);
  const extOffsets = sortedByFreq.slice(JS_BRAHMIC_ALPHABET.length).sort((a, b) => a - b);
  if (extOffsets.length > JS_BRAHMIC_ALPHABET.length) {
    throw new Error(`Too many Brahmic block offsets: ${sortedByFreq.length}`);
  }
  const offToAscii = new Map(topOffsets.map((off, i) => [off, JS_BRAHMIC_ALPHABET[i]]));
  const extToAscii = new Map(extOffsets.map((off, i) => [off, JS_BRAHMIC_ALPHABET[i]]));

  // Encodes chars in `base..base+0x7f` via the 1-byte/2-byte offset tables; any literal char that
  // collides with `~`, `` ` ``, or the offset alphabet is escaped with a leading `` ` ``.
  const encodeBrahmicText = (text: string, base: number): string => {
    let out = '';
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if ((cp & ~0x7f) === base) {
        const off = cp - base;
        const a = offToAscii.get(off);
        if (a !== undefined) {
          out += a;
          continue;
        }
        const ext = extToAscii.get(off);
        if (ext !== undefined) {
          out += '~' + ext;
          continue;
        }
      }
      if (ch === '~' || ch === '`' || JS_BRAHMIC_ALPHABET_SET.has(ch)) {
        out += '`' + ch;
      } else {
        out += ch;
      }
    }
    return out;
  };

  const encodeMapEntries = (
    entries: readonly (TextToKramaMapEntry | TypingTextToKramaMapEntry)[],
    base = 0
  ): string =>
    entries
      .map((e) => {
        const t = base ? encodeBrahmicText(e[0], base) : e[0];
        const k = e[1] ?? null;
        const fb = e[3] ?? null;
        const cbr = e.length > 4 ? (e[4] ?? null) : null;
        const ks = k === null ? '' : Array.isArray(k) ? k.join('/') : String(k);
        if (cbr !== null) return `${t}:${ks}:${fb ?? ''}:${cbr}`;
        if (fb !== null) return `${t}:${ks}:${fb}`;
        if (ks !== '') return `${t}:${ks}`;
        return t;
      })
      .join(',');

  // 3. Encode each script as "flags baseHex tmRef kramaStr mapStr" (flags: `0` not a brahmic
  // script, `1`, `2` with the schwa property, `3` and `4` the same without `VOCALIC_KRAMAS`)
  const scriptLines: string[] = [];
  const typingMapNames = Object.keys(typingMaps).sort();
  /** a typing map in `script_data.txt`: its index in `typingMapNames`, not its name */
  const typingMapIndex = (name: string) => (name ? String(typingMapNames.indexOf(name)) : '');
  const textScriptLines = new Map<string, string>();
  const textTypingMapLines: string[] = [];
  for (const s of scripts) {
    const base = scriptBase[s.script_name] ?? 0;
    const kramaTexts = s.krama_text_arr.map((e) => (typeof e === 'string' ? e : e[0]));
    const kramaLookup = new Map<string, number>();
    kramaTexts.forEach((t, i) => {
      if (!kramaLookup.has(t)) kramaLookup.set(t, i);
    });

    // The krama texts of more than one character are in the map, but for the vocalic r and l of the
    // scripts without letters for them (Tamil ரு is read as ர + ு)
    const mapTexts = new Set(s.text_to_krama_map.map((e) => e[0]));
    const isMultiChar = (text: string) => [...text].length > 1;
    const notInMap = kramaTexts.flatMap((text, i) =>
      isMultiChar(text) && !mapTexts.has(text) ? [i] : []
    );
    const withoutVocalic = notInMap.length > 0;
    if (withoutVocalic && JSON.stringify(notInMap) !== JSON.stringify(VOCALIC_KRAMAS)) {
      throw new Error(`Krama texts of ${s.script_name} missing in its map: ${notInMap.join()}`);
    }
    const flags =
      s.script_type === 'other' ? 0 : (s.schwa_property ? 2 : 1) + (withoutVocalic ? 2 : 0);

    // Losslessly omit the krama texts of more than one character and ancestor prefix entries in
    // text_to_krama_map:
    // - krama == null is omitted only when `text` is NOT in kramaLookup (so decode rebuilds [text])
    // - single krama matching kramaLookup.get(text) is omitted (so decode rebuilds [text, krama])
    // Prefix entries with krama == null whose text IS in kramaLookup are kept explicitly so they
    // never flip from null to a direct krama value.
    const compactMap = s.text_to_krama_map.filter((e) => {
      const [text, krama, next, fb] = e;
      const hasChild = next != null && next.length > 0;
      if (fb == null && typeof krama === 'number' && isMultiChar(text)) {
        if (kramaLookup.get(text) === krama) return false;
      }
      if (hasChild && fb == null) {
        if (
          krama == null
            ? !kramaLookup.has(text)
            : typeof krama === 'number' && kramaLookup.get(text) === krama
        ) {
          return false;
        }
      }
      return true;
    });

    const kramaStr = (base ? kramaTexts.map((t) => encodeBrahmicText(t, base)) : kramaTexts).join(
      ','
    );
    const mapStr = encodeMapEntries(compactMap, base);
    const encode = (typing_map_ref: string) =>
      `${flags} ${base ? base.toString(16) : ''} ${typing_map_ref} ${kramaStr} ${mapStr}`;
    const encoded = encode(s.typing_map_ref ?? '');
    textScriptLines.set(s.script_name, encode(typingMapIndex(s.typing_map_ref ?? '')));
    scriptLines.push(`  ${JSON.stringify(s.script_name)}: ${js_string_literal(encoded)}`);
  }

  // 4. Delta-encode shared typing maps against their best subset parent + attach custom_script_chars_arr
  const tmNames = typingMapNames;
  const stripForCompare = (e: TypingTextToKramaMapEntry) =>
    JSON.stringify([e[0], e[1] ?? null, e[3] ?? null, e[4] ?? null]);
  const tmEntryKeyMaps = new Map<string, Map<string, string>>();
  for (const name of tmNames) {
    tmEntryKeyMaps.set(name, new Map(typingMaps[name].map((e) => [e[0], stripForCompare(e)])));
  }

  const tmLines: string[] = [];
  for (const name of tmNames) {
    const entries = typingMaps[name];
    const myKeys = tmEntryKeyMaps.get(name)!;
    // Choose a strict-subset parent (fewer entries, or same size + lexicographically smaller) with
    // the smallest delta; the strict size/name tie-breaker guarantees an acyclic parent chain.
    let bestParent = '';
    let bestDelta: TypingTextToKramaMapEntry[] = entries;
    for (const cand of tmNames) {
      if (cand === name) continue;
      const candEntries = typingMaps[cand];
      if (candEntries.length > entries.length) continue;
      if (candEntries.length === entries.length && cand > name) continue;
      const candMap = tmEntryKeyMaps.get(cand)!;
      let isSubset = true;
      for (const k of candMap.keys()) {
        if (!myKeys.has(k)) {
          isSubset = false;
          break;
        }
      }
      if (!isSubset) continue;
      const delta = entries.filter((e) => candMap.get(e[0]) !== stripForCompare(e));
      if (delta.length < bestDelta.length) {
        bestParent = cand;
        bestDelta = delta;
      }
    }
    const customs = customByTM[name] ?? [];
    const customStr = customs
      .map((c) => (c[2] != null ? `${c[0]}:${c[1] ?? ''}:${c[2]}` : `${c[0]}:${c[1] ?? ''}`))
      .join(',');
    const encoded = `${bestParent} ${encodeMapEntries(bestDelta)} ${customStr}`;
    textTypingMapLines.push(
      `${typingMapIndex(bestParent)} ${encodeMapEntries(bestDelta)} ${customStr}`
    );
    tmLines.push(`  ${JSON.stringify(name)}: ${js_string_literal(encoded)}`);
  }

  const source = [
    '// Generated by `bun run make-script-data` (lipi_script_data/src/make_output_script_data.ts).',
    '// Do not edit: compact embedded script data and shared typing maps, decoded lazily on first use.',
    '',
    `export const BRAHMIC_ALPHABET = ${js_string_literal(JS_BRAHMIC_ALPHABET)};`,
    `export const BRAHMIC_OFFSETS: readonly number[] = [${topOffsets.join(',')}];`,
    `export const BRAHMIC_EXT_OFFSETS: readonly number[] = [${extOffsets.join(',')}];`,
    '',
    '/** Compact encoded script data per script: `flags baseHex tmRef kramaStr mapStr` */',
    'export const SCRIPT_DATA: { readonly [script: string]: string } = {',
    scriptLines.join(',\n'),
    '};',
    '',
    '/** Compact delta-encoded shared typing maps + custom chars: `parentRef deltaMapStr customStr` */',
    'export const TYPING_MAP_DATA: { readonly [typing_map_ref: string]: string } = {',
    tmLines.join(',\n'),
    '};',
    ''
  ].join('\n');
  fs.rmSync(js_script_data, { recursive: true, force: true });
  fs.mkdirSync(js_script_data, { recursive: true });
  fs.writeFileSync(path.resolve(js_script_data, 'index.ts'), source);
  fs.copyFileSync(CUSTOM_OPTIONS_OUT_FOLDER, path.resolve(js_src, 'custom_options.json'));

  const custom_options: TransOptionsType = JSON.parse(
    fs.readFileSync(CUSTOM_OPTIONS_OUT_FOLDER, 'utf-8')
  );
  // The same encoded data for the Rust crate and the Go module, a line each for the alphabet and the
  // two offset lists, every script (in script list order), every typing map (in name order, a script
  // refers to its index) and every custom option.
  const text = [
    JS_BRAHMIC_ALPHABET,
    topOffsets.join(','),
    extOffsets.join(','),
    ...Object.keys(script_list_obj).map((script) => {
      const line = textScriptLines.get(script);
      if (line === undefined) throw new Error(`No encoded script data for "${script}"`);
      return line;
    }),
    ...textTypingMapLines,
    ...Object.values(custom_options).map(encodeCustomOption)
  ].join('\n');
  write_if_changed(path.resolve(PACKAGES_DIR, 'rust/src/generated/script_data.txt'), text);
  write_if_changed(path.resolve(PACKAGES_DIR, 'go/lipilekhika/data/script_data.txt'), text);
  generate_c_files(text, Object.keys(custom_options));
}

/** A text as a C string literal: ASCII only (octal escapes do not run into a digit after them) */
function cString(text: string): string {
  const bytes = [...Buffer.from(text, 'utf-8')].map((byte) => {
    const c = String.fromCharCode(byte);
    // (`\\?`: no trigraphs)
    if (c === '"' || c === '\\' || c === '?') return `\\${c}`;
    return byte >= 0x20 && byte < 0x7f ? c : `\\${byte.toString(8).padStart(3, '0')}`;
  });
  return `"${bytes.join('')}"`;
}

/**
 * The generated files of the C package (committed):
 * - `include/lipilekhika_ids.h`: the script ids and the flags of the custom options (public)
 * - `src/generated/names.h`: the names of the scripts, languages and aliases, the option keys
 * - `src/generated/script_data.h`: the lines of `script_data.txt`
 */
function generate_c_files(script_data_text: string, option_keys: string[]) {
  const C_DIR = path.resolve(PACKAGES_DIR, 'c');
  const HEADER = [
    '// @generated by `bun run make-script-data` (from the repo root), do not edit.',
    '// clang-format off'
  ];
  const constant = (name: string) => name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  const script_constant = (script: string) => `LIPI_SCRIPT_${constant(script)}`;
  const write = (file: string, lines: string[]) =>
    write_if_changed(path.resolve(C_DIR, file), [...HEADER, ...lines, ''].join('\n'));

  write('include/lipilekhika_ids.h', [
    '#ifndef LIPILEKHIKA_IDS_H',
    '#define LIPILEKHIKA_IDS_H',
    '',
    '/** The scripts. The ids never change. */',
    'typedef enum lipi_script {',
    '  /** No script: an unknown name */',
    '  LIPI_SCRIPT_NONE = 0,',
    Object.entries(script_list_obj)
      .map(([script, id]) => `  ${script_constant(script)} = ${id}`)
      .join(',\n'),
    '} lipi_script;',
    '',
    '/*',
    ' * The custom transliteration options, combined with `|`. An option without a meaning for a pair',
    ' * of scripts is ignored. See https://lipilekhika.in/reference/custom_trans_options/',
    ' */',
    ...option_keys.flatMap((key, i) => [
      '',
      `/** \`${key}\` */`,
      `#define LIPI_OPT_${constant(key)} (1u << ${i})`
    ]),
    '',
    '#endif'
  ]);

  const names = (list: [string, string][], kind: string) =>
    list.map(([name, script]) => `  {${cString(name)}, ${script_constant(script)}, ${kind}},`);
  write('src/generated/names.h', [
    '/** The scripts in the order of their data, then the languages and the aliases */',
    'static const lipi_name LIPI_NAMES[] = {',
    ...names(
      Object.keys(script_list_obj).map((script) => [script, script]),
      'LIPI_NAME_SCRIPT'
    ),
    ...names(
      Object.keys(lang_list_obj).map((lang) => [
        lang,
        LANG_SCRIPT_MAP[lang as keyof typeof LANG_SCRIPT_MAP]
      ]),
      'LIPI_NAME_LANGUAGE'
    ),
    ...names(Object.entries(ALTERNATE_TO_SCRIPT_MAP), 'LIPI_NAME_ALIAS'),
    '};',
    '',
    `#define LIPI_SCRIPTS ${Object.keys(script_list_obj).length}`,
    `#define LIPI_OPTIONS ${option_keys.length}`,
    '',
    '/** By the bit of the option */',
    'static const char *const LIPI_OPTION_KEYS[LIPI_OPTIONS] = {',
    ...option_keys.map((key) => `  ${cString(key)},`),
    '};'
  ]);

  write('src/generated/script_data.h', [
    '/** The lines of `script_data.txt` (see `script_data.h`) */',
    '#define LIPI_LINE(text) {text, sizeof(text) - 1}',
    'static const lipi_str LIPI_DATA[] = {',
    ...script_data_text.split('\n').map((line) => `  LIPI_LINE(${cString(line)}),`),
    '};',
    '#undef LIPI_LINE'
  ]);
}

/** The kramas of the vocalic r and l (`R` to the mAtrA of `lRR`) */
const VOCALIC_KRAMAS = [37, 38, 39, 40, 41, 42, 43, 44];

/**
 * A custom option as `from to rules`:
 * - `from`, `to`: the scripts it applies to, script names and `brahmic`, `other` or `all`
 * - `rules`, separated by `;`: `prev:<prev>:<following>:<replace_with>` or
 *   `direct:<to_replace>:<replace_with>:<replace_text>`
 *
 * The items of a list are separated by `/`.
 */
function encodeCustomOption(option: TransOptionsType[keyof TransOptionsType]): string {
  const scripts = (type?: string, names: readonly string[] = []) =>
    [...(type ? [type] : []), ...names].join('/');
  const rules = option.rules.map((rule) =>
    (rule.type === 'replace_prev_krama_keys'
      ? ['prev', rule.prev.join('/'), rule.following.join('/'), rule.replace_with.join('/')]
      : ['direct', rule.to_replace.join('/'), rule.replace_with.join('/'), rule.replace_text ?? '']
    ).join(':')
  );
  const from = scripts(option.from_script_type, option.from_script_name);
  const to = scripts(option.to_script_type, option.to_script_name);
  return `${from} ${to} ${rules.join(';')}`;
}

/** Writes a committed file, only when its content changes */
function write_if_changed(target: string, content: string) {
  const rel = path.relative(PACKAGES_DIR, target);
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf-8') === content) {
    console.log(`unchanged  ${rel}`);
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  console.log(chalk.green(`updated    ${rel}`));
}

function assertNextDerivable(
  label: string,
  entries: readonly (TextToKramaMapEntry | TypingTextToKramaMapEntry)[]
) {
  const index = new Map(entries.map((e, i) => [e[0], i]));
  const derived: Set<string>[] = Array.from({ length: entries.length }, () => new Set());
  for (let i = 0; i < entries.length; i++) {
    const cps = [...entries[i][0]];
    if (cps.length > 1) {
      const parent = cps.slice(0, -1).join('');
      const pIdx = index.get(parent);
      if (pIdx === undefined) {
        throw new Error(`Missing parent prefix "${parent}" for "${entries[i][0]}" in ${label}`);
      }
      derived[pIdx].add(cps[cps.length - 1]);
    }
  }
  for (let i = 0; i < entries.length; i++) {
    const next = entries[i][2];
    const stored = new Set(next ? [...next] : []);
    if (stored.size !== derived[i].size || [...stored].some((c) => !derived[i].has(c))) {
      throw new Error(
        `Derived next mismatch for "${entries[i][0]}" in ${label}: stored=${JSON.stringify(next)}, derived=${JSON.stringify([...derived[i]].join(''))}`
      );
    }
  }
}

async function copy_script_data_json() {
  const LIST: {
    target: string;
    minify: boolean;
    cmd?: string;
    cwd?: string;
    id?: string;
  }[] = [
    {
      id: 'rust',
      // JSON input of `lipilekhika-datagen` (gitignored). It writes the committed
      // `src/scripts.rs` and `src/custom_options.rs`, rewriting a file only when its content
      // changes (`src/generated/script_data.txt` is written here, by `write_js_script_data`).
      target: path.resolve(PACKAGES_DIR, 'rust/data'),
      minify: true,
      cwd: path.resolve(PACKAGES_DIR, 'rust'),
      cmd: 'cargo run -q -p lipilekhika-datagen'
    }
  ];

  for (const { target, minify, cmd, cwd, id } of LIST) {
    if (fs.existsSync(path.resolve(target))) {
      for (const entry of fs.readdirSync(path.resolve(target))) {
        fs.rmSync(path.resolve(target, entry), { recursive: true, force: true });
      }
    }
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(OUT_FOLDER, target + '/script_data', { recursive: true });
    fs.copyFileSync(CUSTOM_OPTIONS_OUT_FOLDER, target + '/custom_options.json');
    const script_list_data = {
      scripts: script_list_obj,
      langs: lang_list_obj,
      lang_script_map: LANG_SCRIPT_MAP,
      script_alternates_map: ALTERNATE_TO_SCRIPT_MAP
    };
    if (minify) {
      minify_json_file(target + '/custom_options.json');
      fs.readdirSync(target + '/script_data').forEach((file) => {
        if (file.endsWith('.json')) minify_json_file(target + '/script_data/' + file);
      });
      fs.writeFileSync(target + '/script_list.json', JSON.stringify(script_list_data));
    } else {
      fs.writeFileSync(target + '/script_list.json', JSON.stringify(script_list_data, null, 2));
    }
    // Generate the committed Rust source files (`src/scripts.rs`, `src/custom_options.rs`) from the
    // JSON copied above.
    if (cmd) {
      try {
        execSync(cmd, { stdio: 'inherit', cwd });
      } catch (e) {
        console.error(chalk.red(`✖  Error generating ${id} script data`), e);
        if (id === 'rust') {
          // not fatal (the other targets are still generated), but the committed Rust
          // artifacts are now stale, so make that clearly visible
          console.warn(
            chalk.yellow(
              '⚠  packages/rust/src/scripts.rs and src/custom_options.rs were NOT updated with the new ' +
                'script data (src/generated/script_data.txt was, so the crate is now out of sync).\n' +
                '   Install Rust/Cargo with the rustfmt component, then rerun `bun run make-script-data` ' +
                '(or `cargo run -p lipilekhika-datagen` in packages/rust).'
            )
          );
        }
      }
    }
  }
}

const PYTHON_TYPES_PY_TEMPLATE = `# This is generated and should not be edited manually
from typing import Literal

ScriptListType = Literal[${SCRIPT_LIST.map((script) => `"${script}"`).join(', ')}]
"""List of all supported script names"""

LangListType = Literal[${LANG_LIST.map((lang) => `"${lang}"`).join(', ')}]
"""List of all supported language names which are mapped to a script"""

ScriptAndLangListType = Literal[${ALL_LANG_SCRIPT_LIST.map((script) => `"${script}"`).join(', ')}]
"""List of all Supported Script/Language"""

ScriptLangType = ScriptAndLangListType | Literal[${Object.keys(ALTERNATE_TO_SCRIPT_MAP)
  .map((script) => `"${script}"`)
  .join(', ')}]
"""Supported script/language identifier types (aliases allowed)"""

TransliterationOptionsType = Literal[${Object.keys(CustomOptionsInput)
  .map((option) => `"${option}"`)
  .join(', ')}]
`;

function generate_python_types_py() {
  const content = PYTHON_TYPES_PY_TEMPLATE;
  fs.writeFileSync(path.resolve(PACKAGES_DIR, 'python/lipilekhika/types.py'), content);
}

function goOrderedNames(input: Record<string, number>): string[] {
  return Object.entries(input)
    .sort(
      ([aName, aRank], [bName, bRank]) =>
        aRank - bRank || (aName < bName ? -1 : aName > bName ? 1 : 0)
    )
    .map(([name]) => name);
}

function goStringSlice(items: readonly string[]): string {
  return `[]string{\n${items.map((s) => `\t\t${JSON.stringify(s)},`).join('\n')}\n\t}`;
}

function goStringMap(input: Record<string, string>): string {
  const keys = Object.keys(input).sort();
  return `map[string]string{\n${keys.map((k) => `\t\t${JSON.stringify(k)}: ${JSON.stringify(input[k])},`).join('\n')}\n\t}`;
}

function generate_go_script_list_go() {
  const scripts = goOrderedNames(script_list_obj);
  const langs = goOrderedNames(lang_list_obj);
  const content = `// Code generated by \`bun run make-script-data\`; DO NOT EDIT.

package scriptdata

// The keys of the custom options in the order of the data, their rules are applied in this order.
var customOptionKeys = ${goStringSlice(Object.keys(CustomOptionsInput))}

func generatedScriptListData() ScriptListData {
	return ScriptListData{
		Scripts:             ${goStringSlice(scripts)},
		Langs:               ${goStringSlice(langs)},
		LangScriptMap:       ${goStringMap(LANG_SCRIPT_MAP)},
		ScriptAlternatesMap: ${goStringMap(ALTERNATE_TO_SCRIPT_MAP)},
	}
}
`;
  const target = path.resolve(
    PACKAGES_DIR,
    'go/lipilekhika/internal/scriptdata/script_list_gen.go'
  );
  const rel = path.relative(PACKAGES_DIR, target);
  let formatted: string;
  try {
    formatted = execSync('gofmt', { input: content, encoding: 'utf-8' });
  } catch (e) {
    console.warn(
      chalk.yellow(
        `⚠  ${rel} was NOT updated because \`gofmt\` failed or is not installed.\n` +
          '   Install Go, then rerun `bun run make-script-data`.'
      ),
      e instanceof Error ? e.message : e
    );
    return;
  }
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf-8') === formatted) {
    console.log(`unchanged  ${rel}`);
    return;
  }
  fs.writeFileSync(target, formatted, 'utf-8');
  console.log(chalk.green(`updated    ${rel}`));
}

function minify_json_file(file: string) {
  const content = fs.readFileSync(file, 'utf-8');
  const minified = JSON.stringify(JSON.parse(content));
  fs.writeFileSync(file, minified, 'utf-8');
}

async function main() {
  // `make_script_data` resets the output folder, so it runs first
  await make_script_data();
  await make_custom_option_json();
  console.log(chalk.green('✔  Script data generated successfully'));
  try {
    // Directory is gitignored; oxfmt only formats those paths when files are listed
    // explicitly (shell globs are unreliable under Bun execSync).
    const scriptDataFiles = [
      ...fs
        .readdirSync(OUT_FOLDER)
        .filter((f) => f.endsWith('.json'))
        .map((f) => path.join(OUT_FOLDER, f)),
      ...fs
        .readdirSync(TYPING_MAPS_OUT_FOLDER)
        .filter((f) => f.endsWith('.json'))
        .map((f) => path.join(TYPING_MAPS_OUT_FOLDER, f))
    ];
    if (scriptDataFiles.length > 0) {
      execSync(`bun x oxfmt ${scriptDataFiles.map((f) => JSON.stringify(f)).join(' ')}`, {
        cwd: PACKAGE_ROOT
      });
    }
  } catch (e) {
    console.error(chalk.red('✖  Error formatting script data'), e);
  }
  // Always copy/generate downstream artifacts even if formatting fails.
  write_js_script_data();
  generate_go_script_list_go();
  await copy_script_data_json();
  generate_python_types_py();
}

main().catch((err) => {
  console.error(chalk.red('✖  Error generating script data'), err);
  process.exitCode = 1;
});
