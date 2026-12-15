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
  COMPACT_FLAG_HAS_NEXT,
  COMPACT_FLAG_HAS_TRANS,
  COMPACT_NO_OVERFLOW,
  KRAMA_FLAG_HALANT,
  KRAMA_FLAG_NUQTA,
  LIST_KIND_NONE,
  decodeBrahmicText,
  ensureTypingMapLoaded,
  getScriptData,
  kramaEntryText,
  type CompactTrie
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

const trieTransitionPairs = (trie: CompactTrie, idx: number): Map<number, string> => {
  const out = new Map<number, string>();
  if ((trie.flags[idx] & COMPACT_FLAG_HAS_TRANS) === 0) return out;
  if (trie.t0_cp[idx] !== -1) out.set(trie.t0_cp[idx], trie.texts[trie.t0_target[idx]]);
  if (trie.t1_cp[idx] !== -1) out.set(trie.t1_cp[idx], trie.texts[trie.t1_target[idx]]);
  const ovIdx = trie.overflow_idx[idx];
  if (ovIdx !== COMPACT_NO_OVERFLOW) {
    const ov = trie.overflow[ovIdx];
    if (ov.cps !== null && ov.targets !== null) {
      for (let i = 0; i < ov.cps.length; i++) {
        out.set(ov.cps[i], trie.texts[ov.targets[i]]);
      }
    } else if (ov.table !== null) {
      // Collect overflow transitions by checking every codepoint present in `trie.texts`
      const prefix = trie.texts[idx];
      for (let t = 0; t < trie.texts.length; t++) {
        const cand = trie.texts[t];
        if (!cand.startsWith(prefix) || cand.length <= prefix.length) continue;
        const rest = cand.slice(prefix.length);
        const cp = rest.codePointAt(0)!;
        const cpLen = cp > 0xffff ? 2 : 1;
        if (rest.length === cpLen && ov.table.get(cp) === t) {
          out.set(cp, cand);
        }
      }
    }
  }
  return out;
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
      ensureTypingMapLoaded(actual);

      // 1. Metadata
      expect(actual.script_name).toBe(expected.script_name);
      expect(actual.script_id).toBe(expected.script_id);
      expect(actual.script_type).toBe(expected.script_type);
      expect(actual.typing_map_ref).toBe(expected.typing_map_ref);
      if (expected.script_type === 'brahmic') {
        expect(actual.script_type).toBe('brahmic');
        if (actual.script_type === 'brahmic') {
          expect(actual.halant).toBe(expected.halant);
          expect(actual.nuqta ?? null).toBe(expected.nuqta ?? null);
          expect(actual.schwa_property).toBe(expected.schwa_property);
        }
      } else {
        expect(actual.script_type).toBe('other');
        if (actual.script_type === 'other') {
          expect(actual.schwa_character).toBe(expected.schwa_character);
        }
      }

      // 2. Krama array & flat runtime tables
      expect(actual.krama_text_arr).toEqual(expected.krama_text_arr);
      const expectedKramaTexts = expected.krama_text_arr.map(kramaEntryText);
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

      // 3. custom_script_chars_arr & lookup map
      expect(actual.custom_script_chars_arr).toEqual(expected.custom_script_chars_arr);
      expect(actual.map_custom_script_chars_arr.size).toBe(
        new Set(expected.custom_script_chars_arr.map((c) => c[0])).size
      );

      // 4. text_to_krama_map & compact_map (exact index-by-index parity, zero null->krama drift)
      expect(actual.text_to_krama_map.length).toBe(expected.text_to_krama_map.length);

      const expectedKramaLookup = new Map<string, number>();
      expectedKramaTexts.forEach((t, i) => {
        if (!expectedKramaLookup.has(t)) expectedKramaLookup.set(t, i);
      });

      for (let i = 0; i < expected.text_to_krama_map.length; i++) {
        const expEntry: TextToKramaMapEntry = expected.text_to_krama_map[i];
        const actEntry = actual.text_to_krama_map[i];
        const key = expEntry[0];

        expect(actEntry[0]).toBe(key);
        expect(actual.map_text_to_krama_map.get(key)).toBe(i);

        // Exact krama parity (including preserving null when text is in krama_text_arr)
        const expKrama = expandKrama(expEntry[1]);
        const actKrama = expandKrama(actEntry[1]);
        expect(actKrama).toEqual(expKrama);
        if (expKrama === null) {
          expect(actual.compact_map.single_krama[i]).toBe(-1);
          expect(actual.compact_map.fallback_krama_idx[i]).toBe(expectedKramaLookup.get(key) ?? -1);
        }

        // fallback_kind
        expect(actual.compact_map.fallback_kind[i]).toBe(expEntry[3] ?? 0);

        // next_cps & CompactTrie transitions
        const expNextCps = sortedCodePoints(expEntry[2]);
        const actNextCps = [...(actual.next_cps_text_to_krama_map[i] ?? [])].sort((a, b) => a - b);
        expect(actNextCps).toEqual(expNextCps);
        expect((actual.compact_map.flags[i] & COMPACT_FLAG_HAS_NEXT) !== 0).toBe(
          expNextCps.length > 0
        );

        const trans = trieTransitionPairs(actual.compact_map, i);
        expect(trans.size).toBe(expNextCps.length);
        for (const cp of expNextCps) {
          expect(trans.get(cp)).toBe(key + String.fromCodePoint(cp));
        }
      }

      // 4b. Public getScriptInputTexts() matches exact entries and order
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
      expect(actual.typing_text_to_krama_map.length).toBe(expectedTyping.length);
      for (let i = 0; i < expectedTyping.length; i++) {
        const expEntry: TypingTextToKramaMapEntry = expectedTyping[i];
        const actEntry = actual.typing_text_to_krama_map[i];
        expect(actEntry[0]).toBe(expEntry[0]);
        expect(expandKrama(actEntry[1])).toEqual(expandKrama(expEntry[1]));
        expect(actual.compact_typing_map.fallback_kind[i]).toBe(expEntry[3] ?? 0);
        expect(actual.compact_typing_map.custom_back_ref[i]).toBe(expEntry[4] ?? -1);

        const expNextCps = sortedCodePoints(expEntry[2]);
        const actNextCps = [...(actual.next_cps_typing_text_to_krama_map[i] ?? [])].sort(
          (a, b) => a - b
        );
        expect(actNextCps).toEqual(expNextCps);

        const trans = trieTransitionPairs(actual.compact_typing_map, i);
        expect(trans.size).toBe(expNextCps.length);
        for (const cp of expNextCps) {
          expect(trans.get(cp)).toBe(expEntry[0] + String.fromCodePoint(cp));
        }
      }

      // 6. Verify custom_script_chars_arr back_refs are valid indices into typing_text_to_krama_map
      for (const [, backRef] of actual.custom_script_chars_arr) {
        if (backRef !== null) {
          expect(backRef).toBeGreaterThanOrEqual(0);
          expect(backRef).toBeLessThan(actual.typing_text_to_krama_map.length);
        }
      }
    });
  }
});
