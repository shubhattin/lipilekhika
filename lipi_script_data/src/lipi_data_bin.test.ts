// `lipi_data.bin` decoded again and compared with the JSON it is made from: every field of
// every record, every lookup (each text finds its first index) and every trie transition, and
// the file committed for Rust is this one. Run `bun run make-script-data` first (it writes
// output/ and the Rust copy).
import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import path from 'node:path';
import {
  COMPACT_FLAG_HAS_NEXT,
  COMPACT_FLAG_HAS_TRANS,
  DIRECT_KRAMA_FLAG,
  ELEMENT_SIZE,
  EMPTY_U8,
  EMPTY_U16,
  HEADER_SIZE,
  KRAMA_FLAG_HALANT,
  KRAMA_FLAG_NUQTA,
  LIPI_DATA_MAGIC,
  LIPI_DATA_VERSION,
  NONE_I16,
  NONE_REF,
  NO_BLOCK_U32,
  NO_CHAR_U16,
  OVERFLOW_TABLE_FLAG,
  SECTIONS,
  SKIP_CHAR_TAG,
  encodeLipiData,
  hashText,
  type Section
} from './lipi_data_bin';
import { SCRIPT_LIST } from './lang_list';
import type { KramaTextEntry, OutputScriptData, TypingMapData } from './output_script_data_schema';
import type { CustomOptions } from './_custom_options_type';

const OUTPUT_DIR = path.resolve(import.meta.dir, '../output');
const RUST_COPY = path.resolve(import.meta.dir, '../../packages/rust/src/generated/lipi_data.bin');
const GO_COPY = path.resolve(import.meta.dir, '../../packages/go/lipilekhika/data/lipi_data.bin');
const scripts: OutputScriptData[] = SCRIPT_LIST.map((name) =>
  JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'script_data', `${name}.json`), 'utf-8'))
);
const typingMaps: Record<string, TypingMapData> = Object.fromEntries(
  fs
    .readdirSync(path.join(OUTPUT_DIR, 'typing_maps'))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => [
      f.slice(0, -'.json'.length),
      JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'typing_maps', f), 'utf-8'))
    ])
);
const customOptions: CustomOptions = JSON.parse(
  fs.readFileSync(path.join(OUTPUT_DIR, 'custom_options.json'), 'utf-8')
);
const bin = encodeLipiData(scripts, typingMaps, customOptions);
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
const u8At = (at: number) => view.getUint8(at);
const i8At = (at: number) => view.getInt8(at);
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
const u8 = (i: number) => u8At(section.u8s.off + i);
const u16 = (i: number) => u16At(section.u16s.off + i * 2);
const col = (s: Section, i: number) => rec(s, i);
const cps = (t: string) => [...t];
const singleCp = (t: string) => (cps(t).length === 1 ? t.codePointAt(0)! : null);

/** the hash table lookup (`u8s`), as the libraries do it */
function hashLookup(at: number, key: string, keyOf: (i: number) => string): number | null {
  const r = table(at);
  if (r.len === 0) return null;
  let slot = hashText(encoder.encode(key)) & (r.len - 1);
  for (;;) {
    const v = u8(r.off + slot);
    if (v === 0) return null;
    if (keyOf(v - 1) === key) return v - 1;
    slot = (slot + 1) & (r.len - 1);
  }
}

/** the u16 char table lookup (`u16s` + `extra_u16_*`) */
function charLookupU16Of(
  ascii: number,
  primaryId: number,
  primary: number,
  extra: { off: number; len: number } | null,
  cp: number
): number | null {
  let v = EMPTY_U16;
  if (cp < 128) v = u16(ascii + cp);
  else if (cp >> 7 === primaryId) v = u16(primary + (cp & 127));
  else if (extra) {
    for (let k = 0; k < extra.len; k++) {
      if (u32(col('extra_u16_chars', extra.off + k)) === cp) {
        v = u16At(col('extra_u16_vals', extra.off + k));
        break;
      }
    }
  }
  return v === EMPTY_U16 ? null : v;
}
const charLookupU16 = (at: number, cp: number) =>
  charLookupU16Of(u32(at), u32(at + 4), u32(at + 8), ref(at + 12), cp);

/** the u8 char table lookup (`u8s` + `extra_u8_*`) */
function charLookupU8Of(
  ascii: number,
  primaryId: number,
  primary: number,
  extra: { off: number; len: number } | null,
  cp: number
): number | null {
  let v = EMPTY_U8;
  if (cp < 128) v = u8(ascii + cp);
  else if (cp >> 7 === primaryId) v = u8(primary + (cp & 127));
  else if (extra) {
    for (let k = 0; k < extra.len; k++) {
      if (u32(col('extra_u8_chars', extra.off + k)) === cp) {
        v = u8At(col('extra_u8_vals', extra.off + k));
        break;
      }
    }
  }
  return v === EMPTY_U8 ? null : v;
}
const charLookupU8 = (at: number, cp: number) =>
  charLookupU8Of(u32(at), u32(at + 4), u32(at + 8), ref(at + 12), cp);

/** first index of each text */
const firstIndex = (texts: readonly string[]) => {
  const m = new Map<string, number>();
  texts.forEach((t, i) => m.has(t) || m.set(t, i));
  return m;
};

const kramaText = (e: KramaTextEntry) => (typeof e === 'string' ? e : e[0]);
const kramaKind = (e: KramaTextEntry) => (typeof e === 'string' ? 0 : e[1]);
const kramaMatra = (e: KramaTextEntry) => (typeof e === 'string' ? -1 : (e[2] ?? -1));
const expandKrama = (v: number | number[] | null | undefined) =>
  v == null ? null : typeof v === 'number' ? [v] : v;

const normal = scripts.find((s) => s.script_name === 'Normal')!;
const normalKramaIndex = firstIndex(normal.krama_text_arr.map(kramaText));
const ALWAYS_SKIP = [' ', '\n', '\r', '\t', ',', '!', '@', '?', '%'];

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
    expect(section.extra_u16_chars.count).toBe(section.extra_u16_vals.count);
    expect(section.extra_u8_chars.count).toBe(section.extra_u8_vals.count);
    // the krama texts are read 8 bytes at a time: the texts end with 8 NUL bytes
    const strsEnd = section.strs.off + section.strs.count;
    expect([...bin.subarray(strsEnd - 8, strsEnd)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('is the same for the same data', () => {
    expect(encodeLipiData(scripts, typingMaps, customOptions)).toEqual(bin);
  });

  it('is the file committed for Rust and Go', () => {
    const rustCopy: Uint8Array = new Uint8Array(fs.readFileSync(RUST_COPY));
    const goCopy: Uint8Array = new Uint8Array(fs.readFileSync(GO_COPY));
    expect(rustCopy).toEqual(bin);
    expect(goCopy).toEqual(bin);
  });

  scripts.forEach((data, si) => {
    it(`has the data of ${data.script_name}`, () => {
      const s = rec('scripts', si);
      expect(str(s)).toBe(data.script_name);
      expect(u8At(s + 4)).toBe(data.script_id);
      expect(u8At(s + 5)).toBe(data.script_type === 'brahmic' ? 1 : 2);
      const halant = data.script_type === 'brahmic' ? data.halant : null;
      const nuqta = data.script_type === 'brahmic' ? (data.nuqta ?? null) : null;
      if (data.script_type === 'brahmic') {
        expect(u8At(s + 6)).toBe(data.schwa_property ? 1 : 0);
        expect(str(s + 16)).toBe(null);
      } else {
        expect(str(s + 16)).toBe(data.schwa_character);
      }
      expect(str(s + 8)).toBe(halant);
      expect(str(s + 12)).toBe(nuqta);
      const dead = i8At(s + 7);
      expect(dead).toBeGreaterThanOrEqual(-1);
      expect(dead).toBeLessThan(data.text_to_krama_map.length);
      expect(dead >= 0 ? data.text_to_krama_map[dead][0] : null).toBe(
        data.script_name === 'Tamil' ? 'ம்' : null
      );

      // krama metadata
      const kramas = table(s + 20);
      expect(kramas.len).toBe(data.krama_text_arr.length);
      data.krama_text_arr.forEach((entry, k) => {
        const t = kramaText(entry);
        const r = rec('krama_meta', kramas.off + k);
        const packed = u32(r);
        expect(text(packed & 0x3fff, (packed >>> 14) & 0x1f)).toBe(t);
        expect((packed >>> 19) & 0x7).toBe(kramaKind(entry));
        expect(((packed >>> 22) & 0x7f) - 1).toBe(kramaMatra(entry));
        expect((packed & (KRAMA_FLAG_HALANT | KRAMA_FLAG_NUQTA)) >>> 0).toBe(
          ((t === halant ? KRAMA_FLAG_HALANT : 0) | (t === nuqta ? KRAMA_FLAG_NUQTA : 0)) >>> 0
        );
      });

      // the maps: columns, compact entries and their trie transitions
      const kramaTexts = data.krama_text_arr.map(kramaText);
      const typingEntries = data.typing_map_ref ? typingMaps[data.typing_map_ref] : [];
      const makeOverflowTarget = (ovAt: number) => {
        const ov = table(ovAt);
        return (idx: number, cp: number) => {
          expect(idx).toBeLessThan(ov.len);
          const o = rec('ov_recs', ov.off + idx);
          const d = u32(o + 12);
          if ((d & OVERFLOW_TABLE_FLAG) === 0) {
            for (let k = 0; k < u32(o + 4); k++)
              if (u32(col('ov_chars', u32(o) + k)) === cp)
                return u8At(col('ov_targets', u32(o) + k));
            return null;
          }
          const extra = d & ~OVERFLOW_TABLE_FLAG;
          return charLookupU8Of(
            u32(o),
            u32(o + 4),
            u32(o + 8),
            (extra & 0xff) === NONE_REF ? null : { off: extra >>> 8, len: extra & 0xff },
            cp
          );
        };
      };
      for (const [at, ovAt, entries, kramaIndex] of [
        [s + 28, s + 44, data.text_to_krama_map, firstIndex(kramaTexts)],
        [s + 36, s + 52, typingEntries, normalKramaIndex]
      ] as const) {
        const overflowTarget = makeOverflowTarget(ovAt);
        const maps = table(at);
        expect(maps.len).toBe(entries.length);
        const mapIndex = firstIndex(entries.map(([t]) => t));
        entries.forEach((entry, k) => {
          const t = entry[0];
          const k0 = expandKrama(entry[1]);
          const nextStr = entry[2] ?? null;
          const expectedFbKind = entry[3] ?? 0;
          const customBackRef = entry.length > 4 ? (entry[4] ?? null) : null;
          const i = maps.off + k;
          expect(text(u16At(col('map_text_off', i)), u8At(col('map_text_len', i)))).toBe(t);
          const mk = u16At(col('map_krama', i));
          const krama =
            mk === EMPTY_U16
              ? null
              : mk < 0x8000
                ? [mk - 1]
                : i16List(ref(rec('refs', mk & 0x7fff)));
          expect(krama).toEqual(k0);

          const c = rec('compact_maps', i);
          expect(i8At(c + 7)).toBe(k0?.length === 1 && k0[0] >= 0 ? k0[0] : -1);
          expect(u8At(c + 10)).toBe(expectedFbKind);
          expect(i8At(c + 9)).toBe(neg(customBackRef));
          const kind = k0 == null ? 0 : k0.some((x) => x !== -1) ? 1 : k0.includes(-1) ? 2 : 0;
          const flags = u8At(c + 11);
          expect(flags & 3).toBe(kind);
          expect(i8At(c + 8)).toBe(kind === 0 ? (kramaIndex.get(t) ?? -1) : -1);
          expect(flags >> 4).toBe(cps(t).length);
          expect((flags & COMPACT_FLAG_HAS_NEXT) !== 0).toBe((nextStr?.length ?? 0) > 0);

          const expectedBmp: [number, number][] = [];
          const expectedOv: [number, number][] = [];
          for (const n of nextStr ?? '') {
            const cp = singleCp(n);
            const target = mapIndex.get(t + n);
            if (cp !== null && target !== undefined) {
              if (cp <= 0xffff && cp !== NO_CHAR_U16 && expectedBmp.length < 2)
                expectedBmp.push([cp, target]);
              else expectedOv.push([cp, target]);
            }
          }
          expect((flags & COMPACT_FLAG_HAS_TRANS) !== 0).toBe(
            expectedBmp.length + expectedOv.length > 0
          );
          const t0 = u16At(c),
            t1 = u16At(c + 2),
            ovIdx = u8At(c + 6);
          expect(t0).toBe(expectedBmp[0]?.[0] ?? NO_CHAR_U16);
          expect(t1).toBe(expectedBmp[1]?.[0] ?? NO_CHAR_U16);
          if (expectedBmp[0]) expect(u8At(c + 4)).toBe(expectedBmp[0][1]);
          if (expectedBmp[1]) expect(u8At(c + 5)).toBe(expectedBmp[1][1]);
          expect(ovIdx === EMPTY_U8).toBe(expectedOv.length === 0);
          for (const [cp, target] of expectedOv) expect(overflowTarget(ovIdx, cp)).toBe(target);
          if (ovIdx !== EMPTY_U8) expect(overflowTarget(ovIdx, 0x10fffd)).toBe(null);
        });
      }

      const customs = table(s + 60);
      expect(customs.len).toBe(data.custom_script_chars_arr.length);
      data.custom_script_chars_arr.forEach((entry, k) => {
        const r = rec('customs', customs.off + k);
        expect(str(r)).toBe(entry[0]);
        expect(u8At(r + 4)).toBe(entry[2] ?? 0);
        expect(optI16(r + 6)).toBe(entry[1]);
      });

      // every text finds its first index: by hash (multi-codepoint texts, all custom texts) or
      // by char table (one codepoint)
      const mapTexts = data.text_to_krama_map.map(([t]) => t);
      const typingTexts = typingEntries.map(([t]) => t);
      const customTexts = data.custom_script_chars_arr.map(([t]) => t);
      const mapCharLookup = (at: number, cp: number) => {
        const v = charLookupU16(at, cp);
        return v !== null && v < DIRECT_KRAMA_FLAG ? v : null;
      };
      for (const [hashAt, lookupCp, list] of [
        [s + 68, (cp: number) => charLookupU8(s + 100, cp), kramaTexts],
        [s + 76, (cp: number) => mapCharLookup(s + 116, cp), mapTexts],
        [s + 84, (cp: number) => mapCharLookup(s + 132, cp), typingTexts],
        [s + 92, null, customTexts]
      ] as const) {
        const first = firstIndex(list);
        for (const t of list) {
          const cp = singleCp(t);
          if (cp !== null && lookupCp !== null) expect(lookupCp(cp)).toBe(first.get(t)!);
          else expect(hashLookup(hashAt, t, (i) => list[i])).toBe(first.get(t)!);
        }
        expect(hashLookup(hashAt, '\u0000 not a key', (i) => list[i])).toBe(null);
        if (lookupCp !== null) expect(lookupCp(0x10fffd)).toBe(null);
      }

      // the combined tables: skip chars, then map entries, then tagged krama entries, then `~`
      for (const [at, maps, kramas] of [
        [s + 116, mapTexts, kramaTexts],
        [s + 132, typingTexts, normal.krama_text_arr.map(kramaText)]
      ] as const) {
        const expected = new Map<number, number>();
        const add = (cp: number | null, v: number) =>
          cp !== null && !expected.has(cp) && expected.set(cp, v);
        ALWAYS_SKIP.forEach((c) => add(c.codePointAt(0)!, SKIP_CHAR_TAG));
        maps.forEach((t, i) => add(singleCp(t), i));
        kramas.forEach((t, i) => add(singleCp(t), i | DIRECT_KRAMA_FLAG));
        add('~'.codePointAt(0)!, SKIP_CHAR_TAG);
        for (const [cp, v] of expected) expect(charLookupU16(at, cp)).toBe(v);
        expect(charLookupU16(at, 0x10fffd)).toBe(null);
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

  it('has sorted extra char slices', () => {
    scripts.forEach((_, si) => {
      const s = rec('scripts', si);
      for (const [at, secName] of [
        [s + 100, 'extra_u8_chars'],
        [s + 116, 'extra_u16_chars'],
        [s + 132, 'extra_u16_chars']
      ] as const) {
        const r = ref(at + 12);
        if (!r) continue;
        for (let k = 1; k < r.len; k++) {
          expect(u32(col(secName, r.off + k))).toBeGreaterThan(u32(col(secName, r.off + k - 1)));
        }
      }
    });
  });

  it('never uses ASCII as primary block', () => {
    scripts.forEach((_, si) => {
      const s = rec('scripts', si);
      for (const at of [s + 100, s + 116, s + 132]) {
        expect(u32(at + 4)).not.toBe(0);
      }
      expect(u32(s + 100 + 4) === NO_BLOCK_U32 || u32(s + 100 + 4) > 0).toBe(true);
    });
  });

  it('every next character forms an existing key in maps and typing maps', () => {
    for (const data of scripts) {
      const keys = new Set(data.text_to_krama_map.map((e) => e[0]));
      for (const [text, , next] of data.text_to_krama_map) {
        if (!next) continue;
        for (const ch of next) {
          expect(keys.has(text + ch), `${data.script_name}: missing ${text + ch}`).toBe(true);
        }
      }
    }
    for (const [refName, entries] of Object.entries(typingMaps)) {
      const keys = new Set(entries.map((e) => e[0]));
      for (const [text, , next] of entries) {
        if (!next) continue;
        for (const ch of next) {
          expect(keys.has(text + ch), `typing_map ${refName}: missing ${text + ch}`).toBe(true);
        }
      }
    }
  });
});
