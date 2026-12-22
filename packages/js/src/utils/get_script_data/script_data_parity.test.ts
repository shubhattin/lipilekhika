import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  OutputScriptData,
  TextToKramaMapEntry,
  TypingMapData,
  TypingTextToKramaMapEntry
} from '@lipilekhika/script-data/output_script_data_schema';
import { SCRIPT_LIST, type script_list_type } from '../lang_list';
import { getScriptInputTexts } from '../../typing';
import {
  BRAHMIC_ALPHABET,
  BRAHMIC_EXT_OFFSETS,
  BRAHMIC_OFFSETS,
  SCRIPT_DATA,
  TYPING_MAP_DATA
} from '../../script_data';
import {
  KRAMA_FLAG_HALANT,
  KRAMA_FLAG_NUQTA,
  LIST_KIND_NONE,
  decodeBrahmicText,
  getScriptData,
  typing_map_of,
  type TextMap
} from './index';

const OUTPUT_ROOT = path.resolve(import.meta.dirname, '../../../../../lipi_script_data/output');
const SCRIPT_JSON_DIR = path.join(OUTPUT_ROOT, 'script_data');
const TYPING_MAP_JSON_DIR = path.join(OUTPUT_ROOT, 'typing_maps');

const expandKrama = (v: number | number[] | null | undefined): number[] | null => {
  if (v === null || v === undefined) return null;
  return typeof v === 'number' ? [v] : v;
};

const sortedCodePoints = (str: string | null | undefined): number[] => {
  if (!str) return [];
  const cps: number[] = [];
  for (const ch of str) cps.push(ch.codePointAt(0)!);
  return cps.sort((a, b) => a - b);
};

/** Checks a map against its JSON, entry by entry in the same order */
const expectSameMap = (
  map: TextMap,
  expected: readonly (TextToKramaMapEntry | TypingTextToKramaMapEntry)[],
  /** of the script the texts are in */
  krama_texts: readonly string[]
) => {
  expect(map.texts).toEqual(expected.map((entry) => entry[0]));
  for (let i = 0; i < expected.length; i++) {
    const [text, raw_krama, next, fallback_kind] = expected[i];
    expect(map.by_text.get(text)).toBe(map.texts.indexOf(text));

    // (`null` is kept when the text is a krama text)
    const krama = expandKrama(raw_krama);
    expect(map.kramas[i]).toEqual(krama);
    expect(map.single_krama[i]).toBe(krama?.length === 1 ? krama[0] : -1);
    expect(map.fallback_krama_idx[i]).toBe(krama === null ? krama_texts.indexOf(text) : -1);
    expect(map.fallback_kind[i]).toBe(fallback_kind ?? 0);
    // what `has_output` and `is_fully_read` take from it
    if (krama !== null) expect(krama.length).toBeGreaterThan(0);
    if (krama !== null && krama.length > 1) expect(krama.some((k) => k >= 0)).toBe(true);

    const next_cps = map.next_cps[i] ?? [];
    const next_targets = map.next_targets[i] ?? [];
    expect(next_cps.length).toBe(next_targets.length);
    expect([...next_cps].sort((a, b) => a - b)).toEqual(sortedCodePoints(next));
    next_cps.forEach((cp, n) => {
      expect(map.texts[next_targets[n]]).toBe(text + String.fromCodePoint(cp));
    });
  }
};

describe('compact embedded script_data round-trip parity', () => {
  it('covers every script in SCRIPT_LIST and every shared typing map with no extras', () => {
    expect(Object.keys(SCRIPT_DATA).sort()).toEqual([...SCRIPT_LIST].sort());
    const expectedTms = fs
      .readdirSync(TYPING_MAP_JSON_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort();
    expect(Object.keys(TYPING_MAP_DATA).sort()).toEqual(expectedTms);
  });

  it('decodes Brahmic block-offset edge cases (1-byte, ~ext, literal ` escape, SMP, non-block)', () => {
    // 1-byte offset: first entry of BRAHMIC_OFFSETS in Devanagari (0x0900) and Brahmi SMP (0x11000)
    expect(decodeBrahmicText(BRAHMIC_ALPHABET[0], 0x0900)).toBe(
      String.fromCodePoint(0x0900 + BRAHMIC_OFFSETS[0])
    );
    expect(decodeBrahmicText(BRAHMIC_ALPHABET[0], 0x11000)).toBe(
      String.fromCodePoint(0x11000 + BRAHMIC_OFFSETS[0])
    );
    // 2-byte `~X` extended offset
    expect(decodeBrahmicText('~' + BRAHMIC_ALPHABET[0], 0x0900)).toBe(
      String.fromCodePoint(0x0900 + BRAHMIC_EXT_OFFSETS[0])
    );
    // Literal ASCII escapes with backtick (`)
    expect(decodeBrahmicText('`A`~``', 0x0900)).toBe('A~`');
    // Unencoded ASCII (`'` in Tamil) and non-block UTF-8 / SMP surrogate pair pass through intact
    expect(decodeBrahmicText("'ॐ𑀅", 0x0b80)).toBe("'ॐ𑀅");
  });

  for (const script of SCRIPT_LIST as readonly script_list_type[]) {
    it(`reconstructs ${script} faithfully from compact embedded data`, () => {
      const expected: OutputScriptData = JSON.parse(
        fs.readFileSync(path.join(SCRIPT_JSON_DIR, `${script}.json`), 'utf-8')
      );
      const actual = getScriptData(script);
      const typing_map = typing_map_of(actual);

      // 1. Metadata
      expect(actual.script_name).toBe(expected.script_name);
      expect(actual.script_type).toBe(expected.script_type);
      expect(actual.typing_map_ref).toBe(expected.typing_map_ref ?? '');
      const brahmic = expected.script_type === 'brahmic' ? expected : null;
      expect(actual.halant).toBe(brahmic?.halant ?? '');
      expect(actual.nuqta).toBe(brahmic?.nuqta ?? null);
      expect(actual.schwa_property).toBe(brahmic?.schwa_property ?? false);
      expect(actual.schwa_character).toBe(
        expected.script_type === 'other' ? expected.schwa_character : ''
      );

      // 2. Krama array & flat runtime tables
      const expectedKramaTexts = expected.krama_text_arr.map((entry) =>
        typeof entry === 'string' ? entry : entry[0]
      );
      expect(actual.krama_texts).toEqual(expectedKramaTexts);
      for (let i = 0; i < expected.krama_text_arr.length; i++) {
        const entry = expected.krama_text_arr[i];
        const expKind = typeof entry === 'string' ? LIST_KIND_NONE : entry[1];
        const expMatra = typeof entry === 'string' ? -1 : (entry[2] ?? -1);
        expect(actual.krama_kinds[i]).toBe(expKind);
        expect(actual.krama_matra_idx[i]).toBe(expMatra);
        const text = expectedKramaTexts[i];
        let expFlags = 0;
        if (expected.script_type === 'brahmic') {
          if (text === expected.halant) expFlags |= KRAMA_FLAG_HALANT;
          if (expected.nuqta && text === expected.nuqta) expFlags |= KRAMA_FLAG_NUQTA;
        }
        expect(actual.krama_flags[i]).toBe(expFlags);
      }

      // 3. the text to krama map
      expectSameMap(actual.map, expected.text_to_krama_map, expectedKramaTexts);

      // 4. Public getScriptInputTexts() matches exact entries and order
      const expectedInputTexts = expected.text_to_krama_map
        .filter((e) => {
          const k = expandKrama(e[1]);
          return Boolean(e[0]) && k !== null && k.length > 0 && k.every((x) => x >= 0);
        })
        .map((e) => e[0]);
      expect(getScriptInputTexts(script)).toEqual(expectedInputTexts);

      // 5. typing_text_to_krama_map (exact index order required for custom_script_chars_arr back_refs!)
      const expectedTyping: TypingMapData = expected.typing_map_ref
        ? JSON.parse(
            fs.readFileSync(
              path.join(TYPING_MAP_JSON_DIR, `${expected.typing_map_ref}.json`),
              'utf-8'
            )
          )
        : [];
      expectSameMap(typing_map, expectedTyping, getScriptData('Normal').krama_texts);
      expect([...typing_map.custom_back_ref]).toEqual(
        expectedTyping.map((entry) => entry[4] ?? -1)
      );

      // 6. the custom characters, and the indexes between them and the keys
      expect(typing_map.custom_chars).toEqual(
        expected.custom_script_chars_arr.map(([text, back_ref, kind]) => [
          text,
          back_ref,
          kind ?? LIST_KIND_NONE
        ])
      );
      for (const [, back_ref] of typing_map.custom_chars)
        if (back_ref !== null) expect(typing_map.texts[back_ref]).toBeDefined();
      for (const custom of typing_map.custom_back_ref)
        if (custom !== -1) expect(typing_map.custom_chars[custom]).toBeDefined();
    });
  }
});
