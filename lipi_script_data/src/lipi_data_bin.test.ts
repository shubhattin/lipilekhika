// `lipi_data.bin` decoded again and compared with the JSON it is made from: every field of
// every record, every lookup (each text finds its first index) and every trie transition, and
// the files committed for Rust and Zig are this one. Run `bun run make-script-data` first (it
// writes output/ and the Rust and Zig copies).
import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import path from 'node:path';
import {
  COMPACT_FLAG_HAS_NEXT,
  COMPACT_FLAG_HAS_TRANS,
  DIRECT_KRAMA_FLAG,
  ELEMENT_SIZE,
  EMPTY_U16,
  HEADER_SIZE,
  KRAMA_FLAG_HALANT,
  KRAMA_FLAG_NUQTA,
  LIPI_DATA_MAGIC,
  LIPI_DATA_VERSION,
  NONE_I16,
  NONE_REF,
  NO_BLOCK_U32,
  NO_CHAR_U32,
  OVERFLOW_TABLE_FLAG,
  SECTIONS,
  SKIP_CHAR_TAG,
  encodeLipiData,
  hashText,
  type Section
} from './lipi_data_bin';
import { SCRIPT_LIST } from './lang_list';
import type { OutputScriptData } from './output_script_data_schema';
import type { CustomOptions } from './_custom_options_type';

const OUTPUT_DIR = path.resolve(import.meta.dir, '../output');
const RUST_COPY = path.resolve(import.meta.dir, '../../packages/rust/src/generated/lipi_data.bin');
const ZIG_COPY = path.resolve(import.meta.dir, '../../packages/zig/src/generated/lipi_data.bin');
const scripts: OutputScriptData[] = SCRIPT_LIST.map((name) =>
  JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'script_data', `${name}.json`), 'utf-8'))
);
const customOptions: CustomOptions = JSON.parse(
  fs.readFileSync(path.join(OUTPUT_DIR, 'custom_options.json'), 'utf-8')
);
const bin = encodeLipiData(scripts, customOptions);
const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

const section = {} as Record<Section, { off: number; count: number }>;
SECTIONS.forEach((s, i) => {
  section[s] = { off: view.getUint32(16 + i * 8, true), count: view.getUint32(20 + i * 8, true) };
});
const rec = (s: Section, i: number) => {
  expect(i).toBeLessThan(section[s].count);
  return section[s].off + i * ELEMENT_SIZE[s];
};
const u32 = (at: number) => view.getUint32(at, true);
const u16At = (at: number) => view.getUint16(at, true);
const i16 = (at: number) => view.getInt16(at, true);
const optI16 = (at: number) => (i16(at) === NONE_I16 ? null : i16(at));
/** -1 is none */
const neg = (v: number | null | undefined) => v ?? -1;
/** a `Ref` at `at`: `{ off, len }`, null for none */
const ref = (at: number) => {
  const r = u32(at);
  return (r & 0xff) === NONE_REF ? null : { off: r >>> 8, len: r & 0xff };
};
const text = (off: number, len: number) => {
  expect(off + len).toBeLessThanOrEqual(section.strs.count);
  return decoder.decode(bin.subarray(section.strs.off + off, section.strs.off + off + len));
};
const str = (at: number) => {
  const r = ref(at);
  return r && text(r.off, r.len);
};
/** a `Table` `{ off: u32, len: u32 }` */
const table = (at: number) => ({ off: u32(at), len: u32(at + 4) });
const i16List = (r: { off: number; len: number } | null) => {
  if (!r) return null;
  expect(r.off + r.len).toBeLessThanOrEqual(section.i16s.count);
  return Array.from({ length: r.len }, (_, k) => i16(section.i16s.off + (r.off + k) * 2));
};
const strList = (at: number) => {
  const r = ref(at);
  if (!r) return null;
  return Array.from({ length: r.len }, (_, k) => str(rec('refs', r.off + k)));
};
const u16 = (i: number) => u16At(section.u16s.off + i * 2);
const col = (s: Section, i: number) => rec(s, i);
const cps = (t: string) => [...t];
const singleCp = (t: string) => (cps(t).length === 1 ? t.codePointAt(0)! : null);

/** the hash table lookup, as the libraries do it */
function hashLookup(at: number, key: string, keyOf: (i: number) => string): number | null {
  const r = table(at);
  if (r.len === 0) return null;
  let slot = hashText(encoder.encode(key)) & (r.len - 1);
  for (;;) {
    const v = u16(r.off + slot);
    if (v === 0) return null;
    if (keyOf(v - 1) === key) return v - 1;
    slot = (slot + 1) & (r.len - 1);
  }
}
/** the char table lookup of `{ ascii, primary_block_id, primary_block, extra_blocks }` */
function charLookupOf(
  ascii: number,
  primaryId: number,
  primary: number,
  extra: { off: number; len: number } | null,
  cp: number
): number | null {
  let v = EMPTY_U16;
  if (cp < 128) v = u16(ascii + cp);
  else if (cp >> 7 === primaryId) v = u16(primary + (cp & 127));
  else
    for (let k = 0; k < (extra?.len ?? 0); k++) {
      const b = rec('blocks', extra!.off + k);
      if (u32(b) === cp >> 7) {
        v = u16(u32(b + 4) + (cp & 127));
        break;
      }
    }
  return v === EMPTY_U16 ? null : v;
}
const charLookup = (at: number, cp: number) =>
  charLookupOf(u32(at), u32(at + 4), u32(at + 8), ref(at + 12), cp);

/** first index of each text */
const firstIndex = (texts: readonly string[]) => {
  const m = new Map<string, number>();
  texts.forEach((t, i) => m.has(t) || m.set(t, i));
  return m;
};

const normal = scripts.find((s) => s.script_name === 'Normal')!;
const normalKramaIndex = firstIndex(normal.krama_text_arr.map(([t]) => t));
const ALWAYS_SKIP = [' ', '\n', '\r', '\t', ',', '!', '@', '?', '%'];
const LIST_KIND = { anya: 1, vyanjana: 2, mAtrA: 3, svara: 4 } as Record<string, number>;

describe('lipi_data.bin', () => {
  it('has the header and the sections in order', () => {
    expect(decoder.decode(bin.subarray(0, 8))).toBe(LIPI_DATA_MAGIC);
    expect(u32(8)).toBe(LIPI_DATA_VERSION);
    expect(u32(12)).toBe(bin.length);
    let end = HEADER_SIZE;
    for (const s of SECTIONS) {
      expect(section[s].off % 8).toBe(0);
      expect(section[s].off).toBeGreaterThanOrEqual(end);
      end = section[s].off + section[s].count * ELEMENT_SIZE[s];
    }
    expect(end).toBeLessThanOrEqual(bin.length);
    expect(section.scripts.count).toBe(scripts.length);
    // the krama texts are read 8 bytes at a time: the texts end with 8 NUL bytes
    const strsEnd = section.strs.off + section.strs.count;
    expect([...bin.subarray(strsEnd - 8, strsEnd)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('is the same for the same data', () => {
    expect(encodeLipiData(scripts, customOptions)).toEqual(bin);
  });

  it('is the file committed for Rust', () => {
    const committed: Uint8Array = new Uint8Array(fs.readFileSync(RUST_COPY));
    expect(committed).toEqual(bin);
  });

  it('is the file committed for Zig', () => {
    const committed: Uint8Array = new Uint8Array(fs.readFileSync(ZIG_COPY));
    expect(committed).toEqual(bin);
  });

  scripts.forEach((data, si) => {
    it(`has the data of ${data.script_name}`, () => {
      const s = rec('scripts', si);
      expect(str(s)).toBe(data.script_name);
      expect(u32(s + 4)).toBe(data.script_id);
      expect(u32(s + 8)).toBe(data.script_type === 'brahmic' ? 1 : 2);
      const halant = data.script_type === 'brahmic' ? data.halant : null;
      const nuqta = data.script_type === 'brahmic' ? (data.nuqta ?? null) : null;
      if (data.script_type === 'brahmic') {
        expect(u32(s + 12)).toBe(data.schwa_property ? 1 : 0);
        expect(str(s + 24)).toBe(null);
      } else {
        expect(str(s + 24)).toBe(data.schwa_character);
      }
      expect(str(s + 16)).toBe(halant);
      expect(str(s + 20)).toBe(nuqta);
      const dead = view.getInt32(s + 28, true);
      expect(dead).toBeGreaterThanOrEqual(-1);
      expect(dead).toBeLessThan(data.text_to_krama_map.length);
      // a consonant + halant read as one sign: only the Tamil anusvAra
      expect(dead >= 0 ? data.text_to_krama_map[dead][0] : null).toBe(
        data.script_name === 'Tamil' ? 'ம்' : null
      );

      // list and krama metadata
      const lists = table(s + 72);
      expect(lists.len).toBe(data.list.length);
      const matraOf = (item: OutputScriptData['list'][number]) =>
        'mAtrA_krama_ref' in item ? (item.mAtrA_krama_ref[0] ?? -1) : -1;
      data.list.forEach((item, k) => {
        const r = rec('list_meta', lists.off + k);
        expect(view.getUint8(r)).toBe(LIST_KIND[item.type]);
        expect(i16(r + 2)).toBe(matraOf(item));
      });
      const kramas = table(s + 32);
      expect(kramas.len).toBe(data.krama_text_arr.length);
      data.krama_text_arr.forEach(([t, listRef], k) => {
        const r = rec('krama_meta', kramas.off + k);
        expect(text(u16At(r), view.getUint8(r + 2))).toBe(t);
        const item = listRef == null ? undefined : data.list[listRef];
        expect(view.getUint8(r + 3)).toBe(item ? LIST_KIND[item.type] : 0);
        expect(i16(r + 4)).toBe(item ? matraOf(item) : -1);
        expect(u16At(r + 6)).toBe(
          (t === halant ? KRAMA_FLAG_HALANT : 0) | (t === nuqta ? KRAMA_FLAG_NUQTA : 0)
        );
      });

      // the maps: columns, compact entries and their trie transitions
      const kramaTexts = data.krama_text_arr.map(([t]) => t);
      const ov = table(s + 56);
      const overflowTarget = (idx: number, cp: number) => {
        expect(idx).toBeLessThan(ov.len);
        const o = rec('ov_recs', ov.off + idx);
        const d = u32(o + 12);
        if ((d & OVERFLOW_TABLE_FLAG) === 0) {
          for (let k = 0; k < u32(o + 4); k++)
            if (u32(col('ov_chars', u32(o) + k)) === cp)
              return u16At(col('ov_targets', u32(o) + k));
          return null;
        }
        const extra = d & ~OVERFLOW_TABLE_FLAG;
        return charLookupOf(
          u32(o),
          u32(o + 4),
          u32(o + 8),
          (extra & 0xff) === NONE_REF ? null : { off: extra >>> 8, len: extra & 0xff },
          cp
        );
      };
      for (const [at, entries, kramaIndex] of [
        [s + 40, data.text_to_krama_map, firstIndex(kramaTexts)],
        [s + 48, data.typing_text_to_krama_map, normalKramaIndex]
      ] as const) {
        const maps = table(at);
        expect(maps.len).toBe(entries.length);
        const mapIndex = firstIndex(entries.map(([t]) => t));
        entries.forEach(([t, map], k) => {
          const i = maps.off + k;
          expect(text(u16At(col('map_text_off', i)), view.getUint8(col('map_text_len', i)))).toBe(
            t
          );
          const mk = u16At(col('map_krama', i));
          const krama =
            mk === EMPTY_U16
              ? null
              : mk < 0x8000
                ? [mk - 1]
                : i16List(ref(rec('refs', mk & 0x7fff)));
          expect(krama).toEqual(map.krama ?? null);

          const c = rec('compact_maps', i);
          const k0 = map.krama;
          expect(i16(c + 14)).toBe(k0?.length === 1 && k0[0] >= 0 ? k0[0] : -1);
          expect(i16(c + 16)).toBe(neg(map.fallback_list_ref));
          expect(i16(c + 20)).toBe(
            neg('custom_back_ref' in map ? (map.custom_back_ref as number | null) : null)
          );
          const kind = k0 == null ? 0 : k0.some((x) => x !== -1) ? 1 : k0.includes(-1) ? 2 : 0;
          expect(view.getUint8(c + 22)).toBe(kind);
          expect(i16(c + 18)).toBe(kind === 0 ? (kramaIndex.get(t) ?? -1) : -1);
          const flags = view.getUint8(c + 23);
          expect(flags >> 2).toBe(cps(t).length);
          expect((flags & COMPACT_FLAG_HAS_NEXT) !== 0).toBe((map.next?.length ?? 0) > 0);

          const expected: [number, number][] = [];
          for (const n of map.next ?? []) {
            const cp = singleCp(n);
            const target = mapIndex.get(t + n);
            if (cp !== null && target !== undefined) expected.push([cp, target]);
          }
          expect((flags & COMPACT_FLAG_HAS_TRANS) !== 0).toBe(expected.length > 0);
          const t0 = u32(c),
            t1 = u32(c + 4),
            ovIdx = u16At(c + 12);
          expect(t0).toBe(expected[0]?.[0] ?? NO_CHAR_U32);
          expect(t1).toBe(expected[1]?.[0] ?? NO_CHAR_U32);
          if (expected[0]) expect(u16At(c + 8)).toBe(expected[0][1]);
          if (expected[1]) expect(u16At(c + 10)).toBe(expected[1][1]);
          expect(ovIdx === EMPTY_U16).toBe(expected.length <= 2);
          for (const [cp, target] of expected.slice(2))
            expect(overflowTarget(ovIdx, cp)).toBe(target);
          if (ovIdx !== EMPTY_U16) expect(overflowTarget(ovIdx, 0x10fffd)).toBe(null);
        });
      }

      const customs = table(s + 64);
      expect(customs.len).toBe(data.custom_script_chars_arr.length);
      data.custom_script_chars_arr.forEach(([t, listRef, backRef], k) => {
        const r = rec('customs', customs.off + k);
        expect(str(r)).toBe(t);
        expect(optI16(r + 4)).toBe(listRef);
        expect(optI16(r + 6)).toBe(backRef);
      });

      // every text finds its first index: by hash (multi-codepoint texts, all custom texts) or
      // by char table (one codepoint)
      const mapTexts = data.text_to_krama_map.map(([t]) => t);
      const typingTexts = data.typing_text_to_krama_map.map(([t]) => t);
      const customTexts = data.custom_script_chars_arr.map(([t]) => t);
      for (const [hashAt, charAt, list] of [
        [s + 80, s + 112, kramaTexts],
        [s + 88, s + 128, mapTexts],
        [s + 96, s + 144, typingTexts],
        [s + 104, null, customTexts]
      ] as const) {
        const first = firstIndex(list);
        for (const t of list) {
          const cp = singleCp(t);
          if (cp !== null && charAt !== null) expect(charLookup(charAt, cp)).toBe(first.get(t)!);
          else expect(hashLookup(hashAt, t, (i) => list[i])).toBe(first.get(t)!);
        }
        expect(hashLookup(hashAt, '\u0000 not a key', (i) => list[i])).toBe(null);
        if (charAt !== null) expect(charLookup(charAt, 0x10fffd)).toBe(null);
      }

      // the combined tables: skip chars, then map entries, then tagged krama entries, then `~`
      for (const [at, maps, kramas] of [
        [s + 160, mapTexts, kramaTexts],
        [s + 176, typingTexts, normal.krama_text_arr.map(([t]) => t)]
      ] as const) {
        const expected = new Map<number, number>();
        const add = (cp: number | null, v: number) =>
          cp !== null && !expected.has(cp) && expected.set(cp, v);
        ALWAYS_SKIP.forEach((c) => add(c.codePointAt(0)!, SKIP_CHAR_TAG));
        maps.forEach((t, i) => add(singleCp(t), i));
        kramas.forEach((t, i) => add(singleCp(t), i | DIRECT_KRAMA_FLAG));
        add('~'.codePointAt(0)!, SKIP_CHAR_TAG);
        for (const [cp, v] of expected) expect(charLookup(at, cp)).toBe(v);
        expect(charLookup(at, 0x10fffd)).toBe(null);
      }
    });
  });

  it('has the custom options', () => {
    const entries = Object.entries(customOptions);
    expect(section.options.count).toBe(entries.length);
    entries.forEach(([key, option], k) => {
      const o = rec('options', k);
      expect(str(o)).toBe(key);
      expect(strList(o + 4)).toEqual(option.from_script_name ?? null);
      expect(strList(o + 12)).toEqual(option.to_script_name ?? null);
      const types = [undefined, 'brahmic', 'other', 'all'];
      expect(types[u32(o + 8)]).toBe(option.from_script_type);
      expect(types[u32(o + 16)]).toBe(option.to_script_type);
      expect(['', 'input', 'output'][u32(o + 20)]).toBe(option.check_in);
      const rules = ref(o + 24)!;
      expect(rules.len).toBe(option.rules.length);
      option.rules.forEach((rule, j) => {
        const r = rec('rules', rules.off + j);
        expect(u32(r)).toBe(rule.type === 'replace_prev_krama_keys' ? 0 : 1);
        const useReplace = (rule as { use_replace?: boolean }).use_replace;
        expect([undefined, false, true][u32(r + 4)]).toBe(useReplace);
        expect([undefined, 'input', 'output'][u32(r + 8)]).toBe(rule.check_in);
        expect(i16List(ref(r + 20))).toEqual(rule.replace_with);
        if (rule.type === 'replace_prev_krama_keys') {
          expect(i16List(ref(r + 12))).toEqual(rule.prev);
          expect(i16List(ref(r + 16))).toEqual(rule.following);
        } else {
          const groups = ref(r + 24)!;
          expect(
            Array.from({ length: groups.len }, (_, g) => i16List(ref(rec('refs', groups.off + g))))
          ).toEqual(rule.to_replace);
          expect(str(r + 28)).toBe(rule.replace_text ?? null);
        }
      });
    });
  });

  it('has no block id that is the none block', () => {
    for (let k = 0; k < section.blocks.count; k++)
      expect(u32(rec('blocks', k))).not.toBe(NO_BLOCK_U32);
  });
});
